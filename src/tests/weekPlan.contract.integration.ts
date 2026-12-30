import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createApp } from "../app";

const db = new PrismaClient();
const app = createApp();
const ownerIds: number[] = [];
let owner: number;
let other: number;
const day = "2026-03-29";
const root = "/api/week-plan";
const secret = "local-week-plan-integration-tests-only";
const auth = (id = owner) => `Bearer ${jwt.sign({ userId: id }, secret, { expiresIn: "5m" })}`;
const manual = { plannedDate: day, manualTitle: "Comida de prueba", manualCalories: 210, manualProtein: 8 };

beforeAll(async () => {
  process.env.JWT_SECRET = secret;
  for (const name of ["Owner", "Other"]) {
    const user = await db.user.create({
      data: { name, email: `${randomUUID()}@example.test`, password: "unused-test-placeholder" },
    });
    ownerIds.push(user.id);
  }
  [owner, other] = ownerIds;
});

afterAll(async () => {
  try {
    await db.user.deleteMany({ where: { id: { in: ownerIds } } });
  } finally {
    await db.$disconnect();
  }
});

describe("week-plan HTTP contract", () => {
  it("creates and corrects a manual entry, preserving relations and distinguishing null from omission", async () => {
    const { body: created } = await request(app).post(root).set("Authorization", auth())
      .send({ ...manual, mealTime: "14:20", consumed: true }).expect(201);
    const ingredient = await db.ingredient.create({
      data: { name: randomUUID(), unit: "g", createdByUserId: owner, status: "PRIVATE" },
    });
    const linked = await db.shoppingItem.create({
      data: { weekPlanId: created.id, userId: owner, ingredientId: ingredient.id, quantity: 1, unit: "g" },
    });
    try {
      const { body: corrected } = await request(app).patch(`${root}/${created.id}`).set("Authorization", auth())
        .send({ version: created.version, plannedDate: "2026-03-30", mealTime: null,
          manualTitle: "Merienda", manualCalories: null, manualCarbs: 20,
          manualFat: 3, manualFiber: 1, manualNotes: "Sin azúcar", consumed: false }).expect(200);
      expect(corrected).toMatchObject({
        id: created.id, version: created.version + 1, plannedDate: "2026-03-30T12:00:00.000Z",
        mealTime: null, manualCalories: null, manualProtein: 8, manualCarbs: 20,
        manualFat: 3, manualFiber: 1, manualNotes: "Sin azúcar", consumed: false,
        manualTitle: "Merienda", createdAt: created.createdAt, userId: owner,
      });
      expect(await db.shoppingItem.findUnique({ where: { id: linked.id } })).toMatchObject({ weekPlanId: created.id });
      await request(app).get(`${root}/${created.id}`).set("Authorization", auth()).expect(200, corrected);
      await request(app).patch(`${root}/${created.id}`).set("Authorization", auth())
        .send({ manualCalories: 5 }).expect(428);
      await request(app).patch(`${root}/${created.id}`).set("Authorization", auth())
        .send({ version: corrected.version, manualTitle: null }).expect(400);
    } finally {
      await db.ingredient.delete({ where: { id: ingredient.id } });
    }
  });

  it("allows only one simultaneous edit and invalidates a version on the legacy move", async () => {
    const { body } = await request(app).post(root).set("Authorization", auth()).send(manual).expect(201);
    const results = await Promise.all([10, 20].map((manualCalories) =>
      request(app).patch(`${root}/${body.id}`).set("Authorization", auth())
        .send({ version: body.version, manualCalories }),
    ));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const winner = results.find((result) => result.status === 200)!.body;
    await request(app).put(`${root}/${body.id}`).set("Authorization", auth())
      .send({ plannedDate: day }).expect(200);
    await request(app).patch(`${root}/${body.id}`).set("Authorization", auth())
      .send({ version: winner.version, manualCalories: 30 }).expect(409);
  });

  it("keeps records and private ingredients isolated from another user", async () => {
    const { body } = await request(app).post(root).set("Authorization", auth()).send(manual).expect(201);
    await request(app).get(`${root}/${body.id}`).expect(401);
    for (const verb of ["get", "delete"] as const) {
      await request(app)[verb](`${root}/${body.id}`).set("Authorization", auth(other)).expect(404);
    }
    await request(app).put(`${root}/${body.id}`).set("Authorization", auth(other)).send({ plannedDate: day }).expect(404);
    await request(app).patch(`${root}/${body.id}`).set("Authorization", auth(other))
      .send({ version: body.version, consumed: false }).expect(404);
    const { body: entries } = await request(app).get(root).set("Authorization", auth(other))
      .query({ startDate: day, endDate: day }).expect(200);
    expect(entries.some((entry: { id: number }) => entry.id === body.id)).toBe(false);

    const ingredient = await db.ingredient.create({
      data: { name: randomUUID(), unit: "g", createdByUserId: owner, status: "PRIVATE" },
    });
    try {
      await request(app).post(root).set("Authorization", auth(other))
        .send({ plannedDate: day, ingredientId: ingredient.id }).expect(404);
      await request(app).post(`${root}/import`).set("Authorization", auth(other))
        .send({ entries: [{ kind: "ingredient", date: day, ingredientId: ingredient.id, quantity: 10 }] }).expect(400);

      const shared = await db.recipe.create({
        data: { userId: owner, title: randomUUID(), instructions: "Mezclar", isPublic: true,
          ingredients: { create: { ingredientId: ingredient.id, quantity: 25, unit: "g" } } },
      });
      try {
        await request(app).post(root).set("Authorization", auth(other))
          .send({ plannedDate: day, ingredientId: ingredient.id }).expect(201);
      } finally {
        await db.recipe.delete({ where: { id: shared.id } });
      }
    } finally {
      await db.ingredient.delete({ where: { id: ingredient.id } });
    }
  });

  it("deduplicates parallel retries per user and accepts two genuinely identical meals", async () => {
    const key = randomUUID();
    const post = (k: string, user = owner, data = manual) => request(app).post(root)
      .set("Authorization", auth(user)).set("Idempotency-Key", k).send(data);
    const [first, retry] = await Promise.all([post(key).expect(201), post(key).expect(201)]);
    expect(retry.body.id).toBe(first.body.id);
    await post(key, owner, { ...manual, manualTitle: "Otro título" }).expect(409);
    const second = await post(randomUUID()).expect(201);
    const differentUser = await post(key, other).expect(201);
    expect(second.body.id).not.toBe(first.body.id);
    expect(differentUser.body.userId).toBe(other);
    await request(app).delete(`${root}/${first.body.id}`).set("Authorization", auth()).expect(204);
    await post(key).expect(410);
  });

  it("uses calendar-day boundaries and keeps unknown time null", async () => {
    const { body } = await request(app).post(root).set("Authorization", auth())
      .send({ ...manual, mealTime: null }).expect(201);
    expect(body).toMatchObject({ plannedDate: "2026-03-29T12:00:00.000Z", mealTime: null });
    const late = await db.weekPlan.create({
      data: { userId: owner, plannedDate: new Date(`${day}T23:59:59.999Z`), manualTitle: "Tarde" },
    });
    const range = (startDate: string, endDate: string) => request(app).get(root)
      .set("Authorization", auth()).query({ startDate, endDate });
    const sameDay = await range(day, day).expect(200);
    expect(sameDay.body.map((entry: { id: number }) => entry.id)).toEqual(expect.arrayContaining([body.id, late.id]));
    const nextDay = await range("2026-03-30", "2026-03-30").expect(200);
    expect(nextDay.body.map((entry: { id: number }) => entry.id)).not.toContain(late.id);
    await range("2026-02-30", day).expect(400);
    await range("2026-03-30", day).expect(400);
    await range(`${day}T00:00:00+02:00`, `${day}T23:59:59Z`).expect(200);
    await request(app).post(root).set("Authorization", auth())
      .send({ ...manual, plannedDate: "2026-02-30" }).expect(400);

    const nutritionDay = "2026-05-01";
    await request(app).post(root).set("Authorization", auth())
      .send({ ...manual, plannedDate: nutritionDay }).expect(201);
    const nutrition = await request(app).get("/api/profile/weekly-nutrition").set("Authorization", auth())
      .query({ startDate: nutritionDay, endDate: nutritionDay }).expect(200);
    expect(nutrition.body.days).toEqual([expect.objectContaining({ date: nutritionDay, calories: 210 })]);
  });

  it("preserves nested recipe options used by the existing planning form", async () => {
    const ingredient = await db.ingredient.create({
      data: { name: randomUUID(), unit: "g", createdByUserId: owner, status: "PRIVATE" },
    });
    const child = await db.recipe.create({
      data: { userId: owner, title: randomUUID(), instructions: "Mezclar",
        components: { create: { name: "Relleno", options: { create: { name: "A", ingredientId: ingredient.id } } } } },
      include: { components: { include: { options: true } } },
    });
    const parent = await db.recipe.create({
      data: { userId: owner, title: randomUUID(), instructions: "Mezclar",
        components: { create: { name: "Base", options: { create: { name: "B", recipeId: child.id } } } } },
      include: { components: { include: { options: true } } },
    });
    try {
      const selections = [parent.components[0].options[0].id, child.components[0].options[0].id];
      const { body } = await request(app).post(root).set("Authorization", auth())
        .send({ plannedDate: day, recipeId: parent.id, type: "prep", selections }).expect(201);
      expect(body.selections.map((item: { optionId: number }) => item.optionId)).toEqual(expect.arrayContaining(selections));
      await request(app).post(root).set("Authorization", auth())
        .send({ plannedDate: day, recipeId: child.id, selections: [selections[0]] }).expect(400);
    } finally {
      await db.weekPlan.deleteMany({ where: { userId: owner, recipeId: parent.id } });
      await db.recipe.delete({ where: { id: parent.id } });
      await db.recipe.delete({ where: { id: child.id } });
      await db.ingredient.delete({ where: { id: ingredient.id } });
    }
  });

  it("rolls back earlier writes and the key on a database failure, then accepts a mixed batch and replay", async () => {
    const ingredient = await db.ingredient.create({
      data: { name: randomUUID(), unit: "g", createdByUserId: owner, status: "PRIVATE" },
    });
    const recipe = await db.recipe.create({
      data: { userId: owner, title: randomUUID(), servings: 2, instructions: "Mezclar",
        ingredients: { create: { ingredientId: ingredient.id, quantity: 25, unit: "g" } } },
    });
    const key = randomUUID();
    const payload = { entries: [
      { kind: "recipe", date: day, recipeTitle: recipe.title, servings: 1, consumed: false },
      { kind: "manual", date: day, title: "__reject_test_meal__", time: null, calories: 5 },
      { kind: "ingredient", date: day, ingredientName: ingredient.name, quantity: 20, unit: "g" },
    ] };
    const submit = () => request(app).post(`${root}/import`).set("Authorization", auth())
      .set("Idempotency-Key", key).send(payload);
    const counts = () => Promise.all([
      db.weekPlan.count({ where: { userId: owner } }),
      db.shoppingItem.count({ where: { userId: owner } }),
      db.weekPlanRequest.count({ where: { userId: owner, key } }),
    ]);
    try {
      const before = await counts();
      await request(app).post(`${root}/import`).set("Authorization", auth())
        .set("Idempotency-Key", key).send({ entries: [
          payload.entries[0], { kind: "manual", date: "2026-02-30", title: "Fecha inválida" },
        ] }).expect(400);
      expect(await counts()).toEqual(before);
      await db.$executeRaw`ALTER TABLE "WeekPlan" ADD CONSTRAINT "week_plan_test_reject" CHECK ("manualTitle" <> '__reject_test_meal__')`;
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        await submit().expect(500);
        expect(await counts()).toEqual(before);
      } finally {
        log.mockRestore();
        await db.$executeRaw`ALTER TABLE "WeekPlan" DROP CONSTRAINT "week_plan_test_reject"`;
      }

      const { body: saved } = await submit().expect(201);
      const { body: repeated } = await submit().expect(201);
      expect(saved.importedCount).toBe(3);
      expect(repeated.entries.map((entry: { id: number }) => entry.id))
        .toEqual(saved.entries.map((entry: { id: number }) => entry.id));
      expect(saved.entries[0]).toMatchObject({ recipeId: recipe.id, userId: owner });
      expect(saved.entries[1]).toMatchObject({ mealTime: null, manualCalories: 5 });
      expect(saved.entries[2]).toMatchObject({ ingredientId: ingredient.id, ingredientQty: 20 });
      await request(app).post(`${root}/import`).set("Authorization", auth()).set("Idempotency-Key", key)
        .send({ entries: [payload.entries[1]] }).expect(409);
      await request(app).patch(`${root}/${saved.entries[0].id}`).set("Authorization", auth())
        .send({ version: saved.entries[0].version, consumed: true }).expect(409);
    } finally {
      await db.weekPlan.deleteMany({ where: { userId: owner, recipeId: recipe.id } });
      await db.recipe.delete({ where: { id: recipe.id } });
      await db.ingredient.delete({ where: { id: ingredient.id } });
    }
  });
});
