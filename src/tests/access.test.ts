import request from "supertest";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser, TestUser } from "./helpers";
import { accountAttempts, addressAttempts } from "../utils/attemptLimiter";
import { ensureAdminUser } from "../utils/ensureAdminUser";
import { getJwtSecret } from "../utils/jwtSecret";

const app = createApp();
const prisma = new PrismaClient();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const uniqueName = () => `Ana${Date.now()}${Math.floor(Math.random() * 1000)}`;

describe("Acceso y sesiones", () => {
  let user: TestUser;
  let other: TestUser;
  let admin: TestUser;

  beforeEach(async () => {
    accountAttempts.reset();
    addressAttempts.reset();
    user = await createTestUser("acceso");
    other = await createTestUser("otra");
    admin = await createTestUser("admin", "ADMIN");
  });

  afterEach(async () => {
    for (const each of [user, other, admin]) await cleanupTestUser(each.id);
  });

  const login = (identifier: string, password = "password123") =>
    request(app).post("/api/auth/login").send({ identifier, password });

  it("entra con usuario o correo sin distinguir mayúsculas", async () => {
    const username = uniqueName();
    const saved = await request(app)
      .put("/api/auth/account")
      .set(auth(user.token))
      .send({ username });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ username, role: "USER" });

    expect((await login(username.toUpperCase())).body.user.id).toBe(user.id);
    expect((await login(user.email.toUpperCase())).body.user.id).toBe(user.id);
    const legacy = await request(app)
      .post("/api/auth/login")
      .send({ email: user.email, password: "password123" });
    expect(legacy.status).toBe(200);
  });

  it("no trata % ni _ como comodines", async () => {
    expect((await login("%")).status).toBe(401);
    expect((await login(user.email.replace(/./, "_"))).status).toBe(401);
  });

  it("no deja repetir un nombre de usuario ni usar @", async () => {
    const username = uniqueName();
    const save = (token: string, value: string) =>
      request(app)
        .put("/api/auth/account")
        .set(auth(token))
        .send({ username: value });
    expect((await save(user.token, username)).status).toBe(200);
    expect((await save(other.token, username.toLowerCase())).status).toBe(400);
    expect((await save(other.token, "a@b")).status).toBe(400);
  });

  it("acepta contraseñas de un carácter pero no vacías", async () => {
    const change = (newPassword: string) =>
      request(app)
        .post("/api/auth/change-password")
        .set(auth(user.token))
        .send({ currentPassword: "password123", newPassword });
    expect((await change("")).status).toBe(400);
    expect((await change("1")).status).toBe(200);
    expect((await login(user.email, "1")).status).toBe(200);
  });

  it("rechaza un token firmado que no tiene sesión", async () => {
    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET!);
    const res = await request(app).get("/api/auth/me").set(auth(token));
    expect(res.status).toBe(401);
  });

  it("la sesión dura un año", async () => {
    const session = await prisma.session.findFirstOrThrow({
      where: { userId: user.id },
    });
    const days =
      (session.expiresAt.getTime() - session.createdAt.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(365);
  });

  it("lista y cierra sus sesiones, no las de otra persona", async () => {
    const second = (await login(user.email)).body.token;
    const list = await request(app)
      .get("/api/auth/sessions")
      .set(auth(user.token));
    expect(list.body).toHaveLength(2);
    const target = list.body.find((session: any) => !session.current);

    const foreign = await request(app)
      .delete(`/api/auth/sessions/${target.id}`)
      .set(auth(other.token));
    expect(foreign.status).toBe(404);

    const closed = await request(app)
      .delete(`/api/auth/sessions/${target.id}`)
      .set(auth(user.token));
    expect(closed.status).toBe(204);
    const me = await request(app).get("/api/auth/me").set(auth(second));
    expect(me.status).toBe(401);
  });

  it("al cambiar la contraseña cierra las demás sesiones", async () => {
    const second = (await login(user.email)).body.token;
    await request(app)
      .post("/api/auth/change-password")
      .set(auth(user.token))
      .send({ currentPassword: "password123", newPassword: "nueva" });
    const me = (token: string) =>
      request(app).get("/api/auth/me").set(auth(token));
    expect((await me(user.token)).status).toBe(200);
    expect((await me(second)).status).toBe(401);
  });

  it("salir cierra la sesión también en el servidor", async () => {
    const out = await request(app)
      .post("/api/auth/logout")
      .set(auth(user.token));
    expect(out.status).toBe(204);
    const me = await request(app).get("/api/auth/me").set(auth(user.token));
    expect(me.status).toBe(401);
  });

  it("frena los intentos seguidos en una cuenta", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(user.email, "mal")).status).toBe(401);
    }
    expect((await login(user.email)).status).toBe(429);
    expect((await login(other.email)).status).toBe(200);
  });

  it("frena los intentos desde una misma dirección", async () => {
    for (let i = 0; i < 50; i++) addressAttempts.register("203.0.113.9");
    const res = await request(app)
      .post("/api/auth/login")
      .set("CF-Connecting-IP", "203.0.113.9")
      .send({ identifier: user.email, password: "password123" });
    expect(res.status).toBe(429);
  });

  it("solo un admin pone una contraseña nueva, y cierra las sesiones", async () => {
    const reset = (token: string, id: number) =>
      request(app)
        .put(`/api/admin/users/${id}/access`)
        .set(auth(token))
        .send({ password: "2" });
    expect((await reset(other.token, user.id)).status).toBe(403);
    expect((await reset(admin.token, admin.id)).status).toBe(400);

    const res = await reset(admin.token, user.id);
    expect(res.status).toBe(200);
    expect(res.body.password).toBeUndefined();
    const me = await request(app).get("/api/auth/me").set(auth(user.token));
    expect(me.status).toBe(401);
    expect((await login(user.email, "2")).status).toBe(200);
  });

  it("no crea un admin con datos de fábrica ni arranca sin clave", async () => {
    const saved = { ...process.env };
    const before = await prisma.user.count();
    try {
      delete process.env.ADMIN_EMAIL;
      delete process.env.ADMIN_PASSWORD;
      await ensureAdminUser();
      process.env.JWT_SECRET = "default-secret";
      expect(() => getJwtSecret()).toThrow();
      delete process.env.JWT_SECRET;
      expect(() => getJwtSecret()).toThrow();
    } finally {
      process.env = saved;
    }
    expect(await prisma.user.count()).toBe(before);
  });
});
