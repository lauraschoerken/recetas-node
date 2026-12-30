import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Comparing ingredients", () => {
  let user: { id: number; token: string };
  const auth = () => ({ Authorization: `Bearer ${user.token}` });
  const prefix = `Zzbuscar${Date.now()}`;

  beforeAll(async () => {
    user = await createTestUser("search");
    for (let index = 0; index < 13; index++) {
      await request(app).post("/api/ingredients").set(auth()).send({ name: `${prefix} ${index}`, unit: "g" });
    }
  });

  afterAll(async () => {
    await prisma.ingredient.deleteMany({ where: { createdByUserId: user.id } });
    await cleanupTestUser(user.id);
    await prisma.$disconnect();
  });

  const search = (extra = "") => request(app).get(`/api/ingredients/search?q=${prefix}${extra}`).set(auth());

  it("gives ten results unless more are asked for", async () => {
    expect((await search()).body).toHaveLength(10);
    expect((await search("&limit=20")).body).toHaveLength(13);
  });

  it("sends unit, state and variants with the import candidates", async () => {
    const res = await request(app)
      .post("/api/recipes/import/json/review")
      .set(auth())
      .send({ recipes: [{ title: "Comparar", ingredients: [{ name: `${prefix} mezcla`, quantity: 1, unit: "g" }] }] });
    const candidate = res.body.conflicts[0].candidates[0];

    expect(candidate).toMatchObject({ unit: "g", status: "PRIVATE" });
    expect(Array.isArray(candidate.variants)).toBe(true);
  });
});
