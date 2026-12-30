import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { createApp } from "../app";
import { cleanupTestUser, createTestUser, TestUser } from "./helpers";

const app = createApp();
const prisma = new PrismaClient();

describe("recipe ownership and resilience", () => {
  let author: TestUser;
  let consumer: TestUser;

  beforeAll(async () => {
    author = await createTestUser("recipe_source_author");
    consumer = await createTestUser("recipe_source_consumer");
  });

  afterAll(async () => {
    await cleanupTestUser(consumer.id);
    await cleanupTestUser(author.id);
    await prisma.$disconnect();
  });

  async function createPublicSource() {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const response = await request(app)
      .post("/api/recipes")
      .set("Authorization", `Bearer ${author.token}`)
      .send({
        title: `Bechamel ${suffix}`,
        servings: 4,
        isPublic: true,
        ingredients: [{ name: `Leche ${suffix}`, quantity: 500, unit: "ml" }],
      });
    expect(response.status).toBe(201);
    return response.body;
  }

  it("preserves a private favorite when its source is archived", async () => {
    const source = await createPublicSource();
    expect(
      (
        await request(app)
          .post(`/api/recipes/${source.id}/favorite`)
          .set("Authorization", `Bearer ${consumer.token}`)
      ).status,
    ).toBe(200);

    const favorites = await request(app)
      .get("/api/recipes/favorites")
      .set("Authorization", `Bearer ${consumer.token}`);
    expect(favorites.body.data.some((recipe: any) => recipe.id === source.id)).toBe(true);

    expect(
      (
        await request(app)
          .delete(`/api/recipes/${source.id}`)
          .set("Authorization", `Bearer ${author.token}`)
      ).status,
    ).toBe(204);
    expect(await prisma.recipeFavorite.count({ where: { recipeId: source.id } })).toBe(0);
    expect((await prisma.recipe.findUnique({ where: { id: source.id } }))?.status).toBe("ARCHIVED");
    const preserved = await prisma.recipe.findFirst({
      where: {
        userId: consumer.id,
        sourceRecipeId: source.id,
        status: "ACTIVE",
      },
      include: { favorites: true },
    });
    expect(preserved).toMatchObject({
      isPublic: false,
      sourceUpdateAvailable: true,
      sourceChangeReason: "SOURCE_ARCHIVED",
    });
    expect(preserved?.favorites.some((favorite) => favorite.userId === consumer.id)).toBe(true);
  });

  it("replaces a favorite with the previous private version when the source changes", async () => {
    const source = await createPublicSource();
    await request(app)
      .post(`/api/recipes/${source.id}/favorite`)
      .set("Authorization", `Bearer ${consumer.token}`);

    const updated = await request(app)
      .put(`/api/recipes/${source.id}`)
      .set("Authorization", `Bearer ${author.token}`)
      .send({ title: `${source.title} actualizada` });
    expect(updated.status).toBe(200);

    const preserved = await prisma.recipe.findFirst({
      where: { userId: consumer.id, sourceRecipeId: source.id, status: "ACTIVE" },
      include: { favorites: true },
    });
    expect(preserved?.title).toContain("versión guardada");
    expect(preserved?.sourceChangeReason).toBe("SOURCE_UPDATED");
    expect(preserved?.favorites).toHaveLength(1);

    const library = await request(app)
      .get("/api/recipes")
      .set("Authorization", `Bearer ${consumer.token}`);
    expect(library.body.data.some((recipe: any) => recipe.id === source.id)).toBe(false);
    expect(library.body.data.some((recipe: any) => recipe.id === preserved?.id)).toBe(true);
  });

  it("creates an independent private adaptation with source provenance", async () => {
    const source = await createPublicSource();
    const response = await request(app)
      .post(`/api/recipes/${source.id}/fork`)
      .set("Authorization", `Bearer ${consumer.token}`);
    expect(response.status).toBe(201);
    expect(response.body.userId).toBe(consumer.id);
    expect(response.body.isPublic).toBe(false);
    expect(response.body.sourceRecipeId).toBe(source.id);
    expect(response.body.sourceTitleSnapshot).toBe(source.title);
    expect(response.body.ingredients).toHaveLength(1);

    const repeated = await request(app)
      .post(`/api/recipes/${source.id}/fork`)
      .set("Authorization", `Bearer ${consumer.token}`);
    expect(repeated.status).toBe(201);
    expect(repeated.body.id).toBe(response.body.id);
    expect(
      await prisma.recipe.count({
        where: { userId: consumer.id, sourceRecipeId: source.id, status: "ACTIVE" },
      }),
    ).toBe(1);
  });

  it("pins a subrecipe snapshot and rejects circular composition", async () => {
    const source = await createPublicSource();
    const parent = await request(app)
      .post("/api/recipes")
      .set("Authorization", `Bearer ${consumer.token}`)
      .send({
        title: `Lasaña ${Date.now()}`,
        servings: 4,
        components: [
          {
            name: "Salsa",
            options: [{ name: "Bechamel", recipeId: source.id, isDefault: true }],
          },
        ],
      });
    expect(parent.status).toBe(201);
    const option = await prisma.recipeComponentOption.findFirst({
      where: { component: { recipeId: parent.body.id } },
    });
    expect(option?.pinnedRevisionId).toBeTruthy();
    expect(option?.recipeSnapshot).toBeTruthy();

    const circular = await request(app)
      .put(`/api/recipes/${source.id}`)
      .set("Authorization", `Bearer ${author.token}`)
      .send({
        components: [
          {
            name: "Ciclo",
            options: [{ name: "Lasaña", recipeId: parent.body.id, isDefault: true }],
          },
        ],
      });
    // The author cannot use another user's private parent, so it is rejected
    // before a cycle or privacy leak can be introduced.
    expect(circular.status).toBe(400);
  });

  it("stores a plan snapshot so consumed history survives source removal", async () => {
    const source = await createPublicSource();
    const plan = await request(app)
      .post("/api/week-plan")
      .set("Authorization", `Bearer ${consumer.token}`)
      .send({
        recipeId: source.id,
        plannedDate: "2026-11-28",
        servings: 2,
        consumed: true,
      });
    expect(plan.status).toBe(201);
    const stored = await prisma.weekPlan.findUnique({ where: { id: plan.body.id } });
    expect(stored?.recipeSnapshot).toBeTruthy();
  });

  it("keeps repeated ingredient lines with a distinct purpose", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const ingredientName = `Clara de huevo ${suffix}`;
    const response = await request(app)
      .post("/api/recipes")
      .set("Authorization", `Bearer ${consumer.token}`)
      .send({
        title: `Merengue y crema ${suffix}`,
        servings: 4,
        ingredients: [
          { name: ingredientName, quantity: 3, unit: "unidad", purpose: "Para montar" },
          { name: ingredientName, quantity: 2, unit: "unidad", purpose: "Para la masa" },
        ],
      });

    expect(response.status).toBe(201);
    expect(response.body.ingredients).toHaveLength(2);
    expect(response.body.ingredients.map((ingredient: any) => ingredient.purpose)).toEqual([
      "Para montar",
      "Para la masa",
    ]);
  });

  it("stores personal dislikes but still allows buying the item", async () => {
    const source = await createPublicSource();
    const ingredientId = source.ingredients[0].id;
    expect(
      (
        await request(app)
          .post(`/api/preferences/dislikes/ingredient/${ingredientId}`)
          .set("Authorization", `Bearer ${consumer.token}`)
          .send({ note: "No me gustó" })
      ).status,
    ).toBe(200);
    const ingredientPurchase = await request(app)
      .post("/api/shopping-list/add")
      .set("Authorization", `Bearer ${consumer.token}`)
      .send({ items: [{ ingredientId, quantity: 1, unit: "g" }] });
    expect(ingredientPurchase.status).toBe(201);
    expect(ingredientPurchase.body.dislikedIngredientIds).toContain(ingredientId);

    const exclusions = await request(app)
      .get("/api/preferences/dislikes")
      .set("Authorization", `Bearer ${consumer.token}`);
    expect(exclusions.body).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "ingredient", id: ingredientId, note: "No me gustó" }),
      ]),
    );

    expect(
      (
        await request(app)
          .delete(`/api/preferences/dislikes/ingredient/${ingredientId}`)
          .set("Authorization", `Bearer ${consumer.token}`)
      ).status,
    ).toBe(204);
    expect(
      (
        await request(app)
          .post("/api/shopping-list/add")
          .set("Authorization", `Bearer ${consumer.token}`)
          .send({ items: [{ ingredientId, quantity: 1, unit: "g" }] })
      ).status,
    ).toBe(201);

    const product = await prisma.product.create({
      data: { name: `Producto descartado ${Date.now()}`, createdByUserId: consumer.id },
    });
    try {
      await request(app)
        .post(`/api/preferences/dislikes/product/${product.id}`)
        .set("Authorization", `Bearer ${consumer.token}`)
        .send({});
      const productPurchase = await request(app)
        .post("/api/shopping-list/add-product")
        .set("Authorization", `Bearer ${consumer.token}`)
        .send({ productId: product.id, quantity: 1, unit: "unidad" });
      expect(productPurchase.status).toBe(201);
      expect(productPurchase.body.isDisliked).toBe(true);
    } finally {
      await prisma.product.delete({ where: { id: product.id } });
    }
  });
});
