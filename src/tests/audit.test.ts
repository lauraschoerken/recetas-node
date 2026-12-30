import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser } from "./helpers";

const prisma = new PrismaClient();
const app = createApp();

describe("Data audit", () => {
  let owner: { id: number; token: string };
  let admin: { id: number; token: string };
  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });
  const title = `Auditada ${Date.now()}`;
  let recipeId: number;

  const history = async () => {
    const res = await request(app)
      .get(`/api/admin/audit/history?type=recipe&entityId=${recipeId}`)
      .set(auth(admin));
    if (!res.body.items?.length) process.stdout.write(`SIN HISTORIAL ${recipeId} ${res.status} ${JSON.stringify(res.body)}\n`);
    return res.body.items as any[];
  };

  beforeAll(async () => {
    owner = await createTestUser("audit_owner");
    admin = await createTestUser("audit_admin");
    await prisma.user.update({ where: { id: admin.id }, data: { role: "ADMIN" } });
    const created = await request(app)
      .post("/api/recipes")
      .set(auth(owner))
      .send({ title, servings: 1, ingredients: [{ name: "Agua de auditoría", quantity: 1, unit: "g" }] });
    expect([created.status, created.body.error]).toEqual([201, undefined]);
    recipeId = created.body.id;
  });

  afterAll(async () => {
    await cleanupTestUser(owner.id);
    await cleanupTestUser(admin.id);
    await prisma.$disconnect();
  });

  it("records who created and changed a recipe, with field names and no values", async () => {
    await request(app).put(`/api/recipes/${recipeId}`).set(auth(admin)).send({ instructions: "texto secreto" });

    const [updated, created] = await history();

    expect(created).toMatchObject({ action: "CREATE", actorId: owner.id, label: title });
    expect(updated).toMatchObject({ action: "UPDATE", actorId: admin.id });
    expect(updated.fields).toEqual(["instructions"]);
    expect(JSON.stringify(updated)).not.toContain("texto secreto");
  });

  it("keeps the history after deleting and shows it as a removal", async () => {
    await request(app).delete(`/api/recipes/${recipeId}`).set(auth(owner));

    expect((await history())[0]).toMatchObject({ action: "DELETE", actorId: owner.id });
  });

  it("drops events older than a year", async () => {
    await prisma.auditEvent.create({
      data: {
        txId: BigInt(Date.now()),
        entityType: "recipe",
        entityId: recipeId,
        action: "UPDATE",
        createdAt: new Date(Date.now() - 400 * 86_400_000),
      },
    });

    const items = await history();

    expect(items.every((item) => Date.now() - Date.parse(item.createdAt) < 370 * 86_400_000)).toBe(true);
  });

  it("finds incomplete recipes without changing them, and remembers a false positive", async () => {
    const empty = await prisma.recipe.create({ data: { title: `Vacía ${Date.now()}`, userId: owner.id } });
    const scan = async () =>
      (await request(app).get("/api/admin/audit/recipes?issue=NO_INSTRUCTIONS&pageSize=100").set(auth(admin))).body;

    const found = (await scan()).items.find((item: any) => item.id === empty.id);
    expect(found.issues).toEqual(expect.arrayContaining(["NO_IMAGE", "NO_INSTRUCTIONS", "NO_CONTENT"]));

    await request(app)
      .post("/api/admin/audit/dismiss")
      .set(auth(admin))
      .send({ type: "recipe", entityId: empty.id, rule: "NO_INSTRUCTIONS" });

    expect((await scan()).items.find((item: any) => item.id === empty.id)).toBeUndefined();
    expect((await prisma.recipe.findUnique({ where: { id: empty.id } }))!.updatedAt).toEqual(empty.updatedAt);
  });

  it("is for administrators only", async () => {
    for (const path of ["history", "recipes", "recent"]) {
      expect((await request(app).get(`/api/admin/audit/${path}`).set(auth(owner))).status).toBe(403);
    }
  });
});
