import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser, TestUser } from "./helpers";

const app = createApp();
const prisma = new PrismaClient();

describe("Conexión de asistentes", () => {
  let user: TestUser;
  let other: TestUser;

  beforeAll(async () => {
    user = await createTestUser("asistente");
    other = await createTestUser("asistente2");
  });

  afterAll(async () => {
    await cleanupTestUser(user.id);
    await cleanupTestUser(other.id);
  });

  const newKey = async (owner: TestUser, canWrite: boolean) =>
    (
      await request(app)
        .post("/api/access-keys")
        .set("Authorization", `Bearer ${owner.token}`)
        .send({ name: "Pruebas", canWrite })
    ).body;
  const rpc = (key: string, method: string, params?: object) =>
    request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${key}`)
      .send({ jsonrpc: "2.0", id: 1, method, params });
  const call = async (key: string, name: string, args: object) => {
    const { result } = (await rpc(key, "tools/call", { name, arguments: args }))
      .body;
    const text = result.content[0].text;
    return { error: !!result.isError, data: result.isError ? text : JSON.parse(text) };
  };
  const flour = `Harina ${Date.now()}`;
  const recipe = {
    title: "Pan de prueba",
    instructions: "Mezclar\n---\nHornear",
    ingredients: [{ name: flour, quantity: 500, unit: "g" }],
  };

  it("muestra la clave una sola vez y guarda solo su huella", async () => {
    const created = await newKey(user, false);
    expect(created.key).toMatch(/^ma_/);
    const stored = await prisma.accessKey.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored.keyHash).not.toContain(created.key);
    const list = await request(app)
      .get("/api/access-keys")
      .set("Authorization", `Bearer ${user.token}`);
    expect(JSON.stringify(list.body)).not.toContain(created.key);
    expect(JSON.stringify(list.body)).not.toContain(stored.keyHash);
  });

  it("no acepta una sesión como clave ni una clave como sesión", async () => {
    const { key } = await newKey(user, true);
    expect((await rpc(user.token, "ping")).status).toBe(401);
    const me = await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${key}`);
    expect(me.status).toBe(401);
  });

  it("negocia la conexión y responde a los avisos", async () => {
    const { key } = await newKey(user, false);
    const init = await rpc(key, "initialize", { protocolVersion: "2025-03-26" });
    expect(init.body.result.protocolVersion).toBe("2025-03-26");
    const notice = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${key}`)
      .send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notice.status).toBe(202);
    expect((await rpc(key, "desconocido")).body.error.code).toBe(-32601);
  });

  it("una clave de lectura no puede escribir", async () => {
    const { key } = await newKey(user, false);
    const { tools } = (await rpc(key, "tools/list")).body.result;
    expect(tools.map((tool: any) => tool.name)).not.toContain("create_recipe");
    expect((await call(key, "create_recipe", recipe)).error).toBe(true);
  });

  it("crea recetas privadas y solo edita las propias", async () => {
    const mine = (await newKey(user, true)).key;
    const theirs = (await newKey(other, true)).key;
    const created = await call(mine, "create_recipe", { ...recipe, isPublic: true });
    expect(created.error).toBe(false);
    expect(created.data.isPublic).toBe(false);
    const { id } = created.data;

    expect((await call(theirs, "get_recipe", { id })).error).toBe(true);
    expect((await call(theirs, "update_recipe", { id, title: "X" })).error).toBe(true);

    const edited = await call(mine, "update_recipe", {
      id,
      title: "Pan mejorado",
      ingredients: [{ name: flour, quantity: 600, unit: "g" }],
    });
    expect(edited.data.title).toBe("Pan mejorado");
    expect(edited.data.instructions).toBe(recipe.instructions);
    expect(edited.data.ingredients).toHaveLength(1);
    expect(edited.data.ingredients[0].quantity).toBe(600);

    const bad = await call(mine, "update_recipe", {
      id,
      ingredients: [{ name: "", quantity: -1, unit: "g" }],
    });
    expect(bad.error).toBe(true);
    const search = await call(mine, "search_recipes", { search: "Pan mejorado", onlyMine: true });
    expect(search.data.recipes.map((item: any) => item.id)).toContain(id);
  });

  it("deja de funcionar al quitarla, y solo la quita su dueño", async () => {
    const created = await newKey(user, false);
    const revoke = (token: string) =>
      request(app)
        .delete(`/api/access-keys/${created.id}`)
        .set("Authorization", `Bearer ${token}`);
    expect((await revoke(other.token)).status).toBe(404);
    expect((await rpc(created.key, "ping")).status).toBe(200);
    expect((await revoke(user.token)).status).toBe(204);
    expect((await rpc(created.key, "ping")).status).toBe(401);
  });
});
