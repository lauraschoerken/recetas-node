import request from "supertest";
import { createApp } from "../app";
import { recipeService } from "../services/recipe.service";
import { cleanupTestUser, createTestUser } from "./helpers";

const app = createApp();

// Lo que el texto para un asistente permite cuando no conoce un dato.
describe("Importing a recipe with unknown values", () => {
  let user: { id: number; token: string };

  beforeAll(async () => {
    // La búsqueda automática de foto sale a Internet; aquí no interesa.
    jest.spyOn(recipeService as any, "resolveNewIngredientImageUrl").mockResolvedValue("");
    user = await createTestUser("nulls");
  });

  afterAll(async () => {
    await cleanupTestUser(user.id);
  });

  it("accepts null images and nutrition without turning them into zero", async () => {
    const name = `Desconocido ${Date.now()}`;
    const variant = { name: "Crudo", isDefault: true, weightFactor: 1, calories: null, protein: null, carbs: null, fat: null, fiber: null };
    const auth = { Authorization: `Bearer ${user.token}` };
    const recipes = [
      { title: name, servings: 2, imageUrl: null, ingredients: [{ name, quantity: 100, unit: "g", ingredientBaseUnit: "g", imageUrl: null, variants: [variant] }] },
    ];
    // Igual que la web: revisar primero y confirmar lo que es nuevo.
    const review = await request(app).post("/api/recipes/import/json/review").set(auth).send({ recipes });
    const ingredientResolutions = Object.fromEntries(
      review.body.conflicts.map((conflict: any) => [conflict.key, { name, createNew: true }]),
    );
    const res = await request(app).post("/api/recipes/import/json").set(auth).send({ recipes, ingredientResolutions });
    const search = await request(app)
      .get(`/api/ingredients/search?q=${encodeURIComponent(name)}`)
      .set({ Authorization: `Bearer ${user.token}` });

    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(search.body[0].variants.find((item: any) => item.name === "Crudo").calories).toBeNull();
  });
});
