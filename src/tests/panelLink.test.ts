import { createHash, randomBytes } from "crypto";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser, TestUser } from "./helpers";

const app = createApp();
const prisma = new PrismaClient();
const base = "/api/integrations/household";
const callback = "https://panel.example.test/callback/mealagenda";

describe("Conexión con Household", () => {
  let user: TestUser;
  let other: TestUser;
  const previous = process.env.HOUSEHOLD_REDIRECT_URIS;

  beforeAll(async () => {
    process.env.HOUSEHOLD_REDIRECT_URIS = `https://otra.example.test/x, ${callback}`;
    user = await createTestUser("panel");
    other = await createTestUser("panel2");
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.HOUSEHOLD_REDIRECT_URIS;
    else process.env.HOUSEHOLD_REDIRECT_URIS = previous;
    await cleanupTestUser(user.id);
    await cleanupTestUser(other.id);
  });

  const authorize = (changes: object = {}, verifier = "v".repeat(43)) =>
    request(app)
      .post(`${base}/v1/authorize`)
      .set("Authorization", `Bearer ${user.token}`)
      .send({
        clientId: "household",
        redirectUri: callback,
        state: "s".repeat(32),
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
        codeChallengeMethod: "S256",
        scopes: ["profile.read", "mealplan.read", "shopping.read"],
        approved: true,
        ...changes,
      });
  const token = (body: object) =>
    request(app)
      .post(`${base}/v1/token`)
      .send({ clientId: "household", ...body });
  const link = async (changes: object = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    const { body } = await authorize(changes, verifier);
    const code = new URL(body.redirectUrl).searchParams.get("code");
    const exchange = {
      grantType: "authorization_code",
      redirectUri: callback,
      code,
      codeVerifier: verifier,
    };
    return { exchange, granted: (await token(exchange)).body };
  };
  const read = (path: string, access: string) =>
    request(app).get(`${base}/v1/${path}`).set("Authorization", `Bearer ${access}`);

  it("solo vuelve a direcciones registradas y con permiso", async () => {
    expect((await authorize({ redirectUri: "https://malo.example.test/" })).status).toBe(400);
    expect((await authorize({ scopes: ["todo"] })).status).toBe(400);
    expect((await authorize({ codeChallengeMethod: "plain" })).status).toBe(400);
    const denied = new URL((await authorize({ approved: false })).body.redirectUrl);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("code")).toBeNull();
    const anonymous = await request(app).post(`${base}/v1/authorize`).send({});
    expect(anonymous.status).toBe(401);
  });

  it("el código sirve una vez y exige su comprobación", async () => {
    const { exchange, granted } = await link();
    expect(granted.persistentRefreshGrant).toBe(true);
    expect((await token(exchange)).status).toBe(400);

    const { body } = await authorize();
    const code = new URL(body.redirectUrl).searchParams.get("code");
    const wrong = { ...exchange, code, codeVerifier: "x".repeat(43) };
    expect((await token(wrong)).status).toBe(400);
    expect((await token({ ...wrong, codeVerifier: "v".repeat(43) })).status).toBe(400);
  });

  it("lee las comidas del día de su cuenta y nada más", async () => {
    await prisma.weekPlan.createMany({
      data: [
        { userId: user.id, plannedDate: new Date("2026-12-28"), manualTitle: "Cena", mealTime: "21:00", servings: 2 },
        { userId: user.id, plannedDate: new Date("2026-12-28"), manualTitle: "Comida", mealTime: "14:00", servings: 2, consumed: true },
        { userId: user.id, plannedDate: new Date("2026-12-29"), manualTitle: "Mañana", servings: 2 },
        { userId: other.id, plannedDate: new Date("2026-12-28"), manualTitle: "Ajena", servings: 2 },
      ],
    });
    const { granted } = await link();
    const summary = await read("summary?date=2026-12-28", granted.accessToken);
    expect(summary.body.meals.map((meal: any) => [meal.title, meal.done])).toEqual([
      ["Comida", true],
      ["Cena", false],
    ]);
    expect(summary.body.toBuy).toBe(0);
    expect((await read("summary?date=ayer", granted.accessToken)).status).toBe(400);

    const partial = (await link({ scopes: ["shopping.read"] })).granted;
    expect((await read("summary?date=2026-12-28", partial.accessToken)).body.meals).toBeNull();
    expect((await read("me", partial.accessToken)).status).toBe(403);
  });

  it("no sirve como sesión ni una sesión sirve como conexión", async () => {
    const { granted } = await link();
    const me = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${granted.accessToken}`);
    expect(me.status).toBe(401);
    expect((await read("me", user.token)).status).toBe(401);
    expect((await read("me", granted.accessToken)).body.account.id).toBe(`mealagenda_${user.id}`);
  });

  it("se renueva hasta que se quita desde cualquiera de los dos lados", async () => {
    const first = (await link()).granted;
    const renew = { grantType: "refresh_token", refreshToken: first.refreshToken };
    expect((await token(renew)).status).toBe(200);
    const stored = await prisma.panelLink.findUniqueOrThrow({ where: { id: first.connectionId } });
    expect(JSON.stringify(stored)).not.toContain(first.refreshToken);

    const remove = (owner: TestUser) =>
      request(app)
        .delete(`${base}/links/${first.connectionId}`)
        .set("Authorization", `Bearer ${owner.token}`);
    expect((await remove(other)).status).toBe(404);
    expect((await remove(user)).status).toBe(204);
    const rejected = await token(renew);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("invalid_grant");
    expect((await read("me", first.accessToken)).status).toBe(401);

    const second = (await link()).granted;
    await request(app).post(`${base}/v1/revoke`).send({ token: second.refreshToken }).expect(204);
    expect((await read("me", second.accessToken)).status).toBe(401);
  });
});
