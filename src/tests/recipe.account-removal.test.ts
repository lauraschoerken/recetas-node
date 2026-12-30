import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Removing an author's account", () => {
  let author: { id: number; token: string };
  let follower: { id: number; token: string };
  let admin: { id: number; token: string };
  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });

  beforeAll(async () => {
    author = await createTestUser("leaving_author");
    follower = await createTestUser("staying_follower");
    admin = await createTestUser("removing_admin");
    await prisma.user.update({ where: { id: admin.id }, data: { role: "ADMIN" } });
  });

  afterAll(async () => {
    await cleanupTestUser(follower.id);
    await cleanupTestUser(admin.id);
    await prisma.$disconnect();
  });

  it("leaves a private copy to whoever had saved the recipe", async () => {
    const title = `Heredada ${Date.now()}`;
    const source = (
      await request(app)
        .post("/api/recipes")
        .set(auth(author))
        .send({ title, servings: 2, isPublic: true, ingredients: [{ name: "Agua heredada", quantity: 1, unit: "g" }] })
    ).body;
    await request(app).post(`/api/recipes/${source.id}/favorite`).set(auth(follower));

    const removed = await request(app).delete(`/api/admin/users/${author.id}`).set(auth(admin));

    expect(removed.status).toBeLessThan(300);
    const kept = await prisma.recipe.findMany({ where: { userId: follower.id }, include: { ingredients: true } });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ title: `${title} (versión guardada)`, isPublic: false, status: "ACTIVE" });
    expect(kept[0].ingredients).toHaveLength(1);
  });
});
