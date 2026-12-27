import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../app";
import { backupService } from "../services";
import { cleanupTestUser, createTestUser, TestUser } from "./helpers";

const app = createApp();
const prisma = new PrismaClient();

describe("Permisos entre personas", () => {
  let owner: TestUser;
  let intruder: TestUser;
  let admin: TestUser;
  let privateId: number;
  let publicId: number;
  const stamp = Date.now();

  const as = (
    user: TestUser,
    method: "get" | "post" | "put" | "delete",
    path: string,
    body?: object,
  ) =>
    request(app)
      [method](`/api${path}`)
      .set("Authorization", `Bearer ${user.token}`)
      .send(body);
  const ingredient = (id: number) =>
    prisma.ingredient.findUniqueOrThrow({
      where: { id },
      include: { variants: true, conversions: true },
    });

  beforeAll(async () => {
    owner = await createTestUser("duena");
    intruder = await createTestUser("intrusa");
    admin = await createTestUser("jefa", "ADMIN");
    privateId = (
      await as(owner, "post", "/ingredients", { name: `Secreto ${stamp}` })
    ).body.id;
    publicId = (
      await as(admin, "post", "/ingredients", { name: `Publico ${stamp}` })
    ).body.id;
    for (const id of [privateId, publicId]) {
      await prisma.ingredientVariant.create({
        data: { ingredientId: id, name: "Cocido", calories: 50 },
      });
      await prisma.unitConversion.create({
        data: { ingredientId: id, unitName: "taza", gramsPerUnit: 100 },
      });
    }
  });

  afterAll(async () => {
    for (const user of [owner, intruder, admin]) await cleanupTestUser(user.id);
    await prisma.ingredient.deleteMany({
      where: { id: { in: [privateId, publicId] } },
    });
  });

  it("nadie toca el ingrediente privado de otra persona", async () => {
    const before = await ingredient(privateId);
    const variant = before.variants.find((item) => item.name === "Cocido")!;
    const conversion = before.conversions.find((c) => c.unitName === "taza")!;
    const attempts = [
      as(intruder, "put", `/ingredients/${privateId}`, { name: "Robado" }),
      as(intruder, "post", `/ingredients/${privateId}/variants`, { name: "Z" }),
      as(intruder, "put", `/ingredients/variants/${variant.id}`, { calories: 1 }),
      as(intruder, "delete", `/ingredients/variants/${variant.id}`),
      as(intruder, "post", `/ingredients/${privateId}/conversions`, {
        unitName: "z",
        gramsPerUnit: 1,
      }),
      as(intruder, "put", `/ingredients/conversions/${conversion.id}`, {
        gramsPerUnit: 1,
      }),
      as(intruder, "delete", `/ingredients/conversions/${conversion.id}`),
    ];
    for (const attempt of attempts) expect((await attempt).status).toBe(403);
    expect(await ingredient(privateId)).toEqual(before);
  });

  it("el catálogo público se completa entre todos, pero solo borra un admin", async () => {
    const before = await ingredient(publicId);
    const variant = before.variants.find((item) => item.name === "Cocido")!;
    const edit = await as(intruder, "put", `/ingredients/variants/${variant.id}`, {
      calories: 60,
    });
    expect(edit.status).toBe(200);
    const remove = (user: TestUser) =>
      as(user, "delete", `/ingredients/variants/${variant.id}`);
    expect((await remove(intruder)).status).toBe(403);
    expect((await remove(admin)).status).toBe(204);
  });

  it("escribir un ingrediente nuevo en una receta lo crea privado", async () => {
    const name = `Nuevo ${stamp}`;
    const first = await as(owner, "post", "/recipes", {
      title: "Una",
      ingredients: [{ name, quantity: 1, unit: "g" }],
    });
    expect(first.status).toBe(201);
    const created = await prisma.ingredient.findMany({ where: { name } });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      status: "PRIVATE",
      createdByUserId: owner.id,
    });
    const second = await as(intruder, "post", "/recipes", {
      title: "Otra",
      ingredients: [{ name, quantity: 1, unit: "g" }],
    });
    expect(second.body.ingredients[0].id).not.toBe(created[0].id);
  });

  it("si una edición falla, la receta conserva sus ingredientes", async () => {
    const { body } = await as(owner, "post", "/recipes", {
      title: "Entera",
      ingredients: [
        { ingredientId: privateId, name: "a", quantity: 1, unit: "g" },
        { ingredientId: publicId, name: "b", quantity: 2, unit: "g" },
      ],
      components: [
        { name: "Salsa", options: [{ name: "x", ingredientId: publicId, quantity: 1, unit: "g" }] },
      ],
    });
    const same = { ingredientId: publicId, name: "b", quantity: 1, unit: "g" };
    const failures = [
      { ingredients: [{ ...same, ingredientId: 999999999 }] },
      { ingredients: [same, same] },
      { components: [{ name: "Rota", options: [{ name: "x", recipeId: 999999999 }] }] },
    ];
    for (const change of failures) {
      const res = await as(owner, "put", `/recipes/${body.id}`, change);
      expect(res.status).toBe(400);
    }
    const after = await as(owner, "get", `/recipes/${body.id}`);
    expect(after.body.ingredients).toHaveLength(2);
    expect(after.body.components).toHaveLength(1);
  });

  it("no se puede incluir la receta privada de otra persona", async () => {
    const secret = await as(owner, "post", "/recipes", {
      title: "Privada",
      ingredients: [{ ingredientId: publicId, name: "x", quantity: 1, unit: "g" }],
    });
    const res = await as(intruder, "post", "/recipes", {
      title: "Curiosa",
      components: [{ name: "x", options: [{ name: "x", recipeId: secret.body.id }] }],
    });
    expect(res.status).toBe(400);
  });

  it("publicar no choca con un ingrediente público del mismo nombre", async () => {
    const twin = await prisma.ingredient.create({
      data: {
        name: `Publico ${stamp}`,
        unit: "g",
        status: "PRIVATE",
        createdByUserId: owner.id,
      },
    });
    const res = await as(owner, "post", "/recipes", {
      title: "Publicada",
      isPublic: true,
      ingredients: [{ ingredientId: twin.id, name: "x", quantity: 1, unit: "g" }],
    });
    expect(res.status).toBe(201);
    expect((await ingredient(twin.id)).status).toBe("PRIVATE");
  });

  it("no se puede fusionar, mirar ni regalar la tienda de otra persona", async () => {
    const theirs = (await as(owner, "post", "/stores", { name: "Suya" })).body;
    const mine = (
      await as(intruder, "post", "/stores", { name: "Mía", userId: owner.id })
    ).body;
    expect(mine.user.id).toBe(intruder.id);
    await as(intruder, "post", "/household", { name: "Hogar" });
    const merge = await as(intruder, "post", `/stores/${mine.id}/merge`, {
      targetStoreId: theirs.id,
    });
    expect(merge.status).toBe(404);
    expect(await prisma.userStore.count({ where: { id: theirs.id } })).toBe(1);

    await as(intruder, "post", `/stores/${mine.id}/ingredients`, {
      ingredientId: publicId,
      userId: owner.id,
      storeId: theirs.id,
    });
    expect(
      await prisma.userStoreIngredient.count({ where: { storeId: theirs.id } }),
    ).toBe(0);
  });

  it("las alertas y las propuestas son de cada uno", async () => {
    const alert = await prisma.stockAlert.create({
      data: {
        userId: owner.id,
        ingredientId: publicId,
        minimum: 1,
        beforeQty: 1,
        afterQty: 0,
        deltaQty: -1,
        triggerType: "MANUAL",
      },
    });
    const res = await as(intruder, "put", `/alerts/${alert.id}`, {
      status: "RESOLVED",
    });
    expect(res.status).toBe(404);

    const proposal = await as(owner, "post", "/ingredient-proposals", {
      type: "EDIT_FIELD",
      ingredientId: publicId,
      fieldName: "unit",
      proposedValue: "ml",
    });
    const path = `/ingredient-proposals/${proposal.body.id}`;
    expect((await as(intruder, "get", path)).status).toBe(404);
    expect((await as(owner, "get", path)).status).toBe(200);
    const forged = await as(owner, "post", "/ingredient-proposals", {
      type: "EDIT_FIELD",
      ingredientId: publicId,
      fieldName: "createdByUserId",
      proposedValue: owner.id,
    });
    expect(forged.status).toBe(400);
  });

  it("solo un admin crea productos públicos, y las listas propias responden", async () => {
    const product = await as(owner, "post", "/products", {
      name: `Jabon ${stamp}`,
      isGlobal: true,
    });
    expect(product.body.status).toBe("PRIVATE");
    expect((await as(owner, "get", "/products/hidden")).status).toBe(200);
    expect((await as(owner, "get", "/products/proposals")).status).toBe(200);
    const scope = await as(owner, "put", "/household/planning-scope", {
      scope: "own",
    });
    expect(scope.status).toBe(200);
  });

  it("no se apuntan comidas a quien no es del hogar", async () => {
    const recipe = await as(owner, "post", "/recipes", {
      title: "Comida",
      ingredients: [{ ingredientId: publicId, name: "x", quantity: 1, unit: "g" }],
    });
    const plan = await prisma.weekPlan.create({
      data: {
        userId: owner.id,
        recipeId: recipe.body.id,
        plannedDate: new Date(),
        servings: 2,
        type: "meal",
      },
    });
    await as(owner, "post", `/shopping/week-plan/${plan.id}/consume`, {
      myPercentage: 50,
      householdShares: [{ userId: intruder.id, percentage: 50 }],
    });
    expect(await prisma.weekPlan.count({ where: { userId: intruder.id } })).toBe(0);
    const after = await prisma.weekPlan.findUniqueOrThrow({ where: { id: plan.id } });
    expect(after.consumed).toBe(false);
  });

  it("una copia personal no reescribe el catálogo público", async () => {
    const before = await ingredient(publicId);
    const res = await as(intruder, "post", "/backup/import", {
      mode: "overwrite",
      data: {
        ingredients: [{ name: before.name, unit: "ml", variants: [], conversions: [] }],
      },
    });
    expect(res.status).toBeLessThan(300);
    expect(await ingredient(publicId)).toEqual(before);
  });

  it("una copia que falla a medias no cambia nada", async () => {
    const name = `Medias ${stamp}`;
    const recipe = await as(owner, "post", "/recipes", {
      title: `R ${stamp}`,
      ingredients: [{ ingredientId: publicId, name: "x", quantity: 1, unit: "g" }],
    });
    await expect(
      backupService.importData(
        {
          ingredients: [{ name, unit: "g" }],
          recipes: [
            {
              title: `R ${stamp}`,
              ingredients: [{ ingredientName: name, quantity: "mal", unit: "g" }],
            },
          ],
        },
        owner.id,
        "overwrite",
      ),
    ).rejects.toBeDefined();
    expect(await prisma.ingredient.count({ where: { name } })).toBe(0);
    expect(
      await prisma.recipeIngredient.count({
        where: { recipeId: recipe.body.id },
      }),
    ).toBe(1);
  });

  it("restaurar todo exige una copia global completa", async () => {
    const before = await prisma.ingredient.count();
    await expect(
      backupService.importGlobal({ data: { recipes: [] } }, "overwrite"),
    ).rejects.toThrow("No se ha cambiado nada");
    expect(await prisma.ingredient.count()).toBe(before);
  });
});
