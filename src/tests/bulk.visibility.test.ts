import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Changing visibility in bulk", () => {
  let owner: { id: number; token: string };
  let other: { id: number; token: string };
  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });
  const stamp = Date.now();
  const names: string[] = [];

  const recipe = async (user: { token: string }, title: string, isPublic = false) => {
    const ingredient = `Lote ${title} ${stamp}`;
    names.push(ingredient);
    const res = await request(app)
      .post("/api/recipes")
      .set(auth(user))
      .send({ title: `${title} ${stamp}`, isPublic, servings: 1, ingredients: [{ name: ingredient, quantity: 1, unit: "g" }] });
    return res.body.id as number;
  };
  const change = (body: object) => request(app).post("/api/recipes/visibility").set(auth(owner)).send(body);

  beforeAll(async () => {
    owner = await createTestUser("bulk_owner");
    other = await createTestUser("bulk_other");
  });

  afterAll(async () => {
    await cleanupTestUser(owner.id);
    await cleanupTestUser(other.id);
    await prisma.ingredient.deleteMany({ where: { name: { in: names } } });
    await prisma.$disconnect();
  });

  it("previews what would be exposed without changing anything", async () => {
    const id = await recipe(owner, "Previa");

    const res = await change({ ids: [id], isPublic: true, preview: true });

    expect(res.body.results).toEqual([expect.objectContaining({ id, result: "change" })]);
    expect(res.body.exposedIngredients).toEqual([`Lote previa ${stamp}`]);
    expect((await prisma.recipe.findUnique({ where: { id } }))!.isPublic).toBe(false);
  });

  it("reports each recipe and never touches someone else's", async () => {
    const mine = await recipe(owner, "Mia");
    const already = await recipe(owner, "YaPublica", true);
    const theirs = await recipe(other, "Ajena");

    const res = await change({ ids: [mine, already, theirs], isPublic: true });

    expect(res.body.results.map((item: any) => item.result)).toEqual(["changed", "unchanged", "not_found"]);
    expect((await prisma.recipe.findUnique({ where: { id: theirs } }))!.isPublic).toBe(false);
    expect((await prisma.recipe.findUnique({ where: { id: mine } }))!.isPublic).toBe(true);
  });

  it("rejects an empty or oversized selection", async () => {
    expect((await change({ ids: [], isPublic: true })).status).toBe(400);
    expect((await change({ ids: Array.from({ length: 101 }, (_, i) => i + 1), isPublic: true })).status).toBe(400);
    expect((await change({ ids: [1] })).status).toBe(400);
  });

  it("proposes only the person's private ingredients", async () => {
    const create = async (name: string) =>
      (await request(app).post("/api/ingredients").set(auth(owner)).send({ name, unit: "g" })).body.id as number;
    names.push(`Propuesta ${stamp}`, `Enviada ${stamp}`);
    const fresh = await create(`Propuesta ${stamp}`);
    const sent = await create(`Enviada ${stamp}`);
    await request(app).patch(`/api/ingredients/${sent}/propose`).set(auth(owner));

    const res = await request(app)
      .post("/api/ingredients/propose")
      .set(auth(owner))
      .send({ ids: [fresh, sent, 999999] });

    expect(res.body.results.map((item: any) => item.result)).toEqual(["changed", "unchanged", "not_found"]);
  });
});
