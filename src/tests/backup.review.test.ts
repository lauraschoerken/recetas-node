import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Import in review mode", () => {
  let user: { id: number; token: string };
  const name = `Review only ${Date.now()}`;
  const importAs = (mode: string) =>
    request(app)
      .post("/api/backup/import")
      .set({ Authorization: `Bearer ${user.token}` })
      .send({ mode, data: { ingredients: [{ name, unit: "g" }] } });

  beforeAll(async () => {
    user = await createTestUser("review");
  });

  afterAll(async () => {
    await prisma.ingredient.deleteMany({ where: { name } });
    await cleanupTestUser(user.id);
    await prisma.$disconnect();
  });

  it("reports what would be created without writing it", async () => {
    const res = await importAs("review");

    expect(res.status).toBe(200);
    expect(res.body.results.ingredients).toEqual({ created: 1, skipped: 0, updated: 0 });
    expect(await prisma.ingredient.count({ where: { name } })).toBe(0);
  });

  it("still writes in keep mode", async () => {
    await importAs("keep");

    expect(await prisma.ingredient.count({ where: { name } })).toBe(1);
  });
});
