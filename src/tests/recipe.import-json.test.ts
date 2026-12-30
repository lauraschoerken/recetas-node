import { PrismaClient } from "@prisma/client";
import { promises as dns } from "node:dns";
import { createTestUser, cleanupTestUser, TestUser } from "./helpers";
import { recipeService } from "../services/recipe.service";
import { createRecipeImportContractFixtures } from "./fixtures/recipe-import-contract";

const prisma = new PrismaClient();

const completeIngredientInput = (name: string, overrides: Record<string, any> = {}) => ({
  name,
  quantity: 100,
  unit: "g",
  ingredientBaseUnit: "g",
  imageUrl: "https://example.test/ingredient.jpg",
  variants: [
    {
      name: "Crudo",
      isDefault: true,
      weightFactor: 1,
      calories: 100,
      protein: 5,
      carbs: 10,
      fat: 4,
      fiber: 2,
    },
  ],
  conversions: [],
  ...overrides,
});

describe("Recipe JSON import - ingredient state and conversions", () => {
  let user: TestUser;

  beforeAll(async () => {
    jest.spyOn(dns, "lookup").mockImplementation(
      async () => [{ address: "93.184.216.34", family: 4 }] as any,
    );
    jest.spyOn(global, "fetch").mockImplementation(
      async (input) => {
        if (String(input).includes("commons.wikimedia.org/w/api.php")) {
          return {
            status: 200,
            ok: true,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              query: {
                pages: {
                  1: {
                    imageinfo: [
                      {
                        thumburl:
                          "https://upload.wikimedia.org/fallback-ingredient.jpg",
                      },
                    ],
                  },
                },
              },
            }),
          } as any;
        }
        return {
          status: 200,
          ok: true,
          headers: new Headers({ "content-type": "image/jpeg" }),
          body: { cancel: jest.fn().mockResolvedValue(undefined) },
        } as any;
      },
    );
    user = await createTestUser("recipe_json_import");
  });

  afterAll(async () => {
    await cleanupTestUser(user.id);
    jest.restoreAllMocks();
  });

  it("reuses the existing ingredient and creates missing states and conversions when importing JSON", async () => {
    const ingredientName = `Tomate import ${Date.now()}`;

    const existingIngredient = await prisma.ingredient.create({
      data: {
        name: ingredientName,
        unit: "g",
        status: "GLOBAL",
        variants: {
          create: [{ name: "Crudo", isDefault: true, weightFactor: 1 }],
        },
        conversions: {
          create: [{ unitName: "kg", gramsPerUnit: 1000 }],
        },
      },
      include: { variants: true, conversions: true },
    });

    const result = await recipeService.importFromJson(
      [
        {
          title: `Receta ${Date.now()} importada`,
          servings: 2,
          ingredients: [
            {
              name: ingredientName,
              quantity: 250,
              unit: "g",
              variantName: "Cocinado",
              cookedVariantName: "Cocinado",
              variants: [
                { name: "Crudo", isDefault: true, weightFactor: 1 },
                { name: "Cocinado", isDefault: false, weightFactor: 1.5 },
              ],
              conversions: [
                { unitName: "kg", gramsPerUnit: 1000 },
                { unitName: "cucharada", gramsPerUnit: 15 },
              ],
            },
          ],
        },
      ],
      user.id,
    );

    expect(result.importedCount).toBe(1);

    const importedRecipe = await prisma.recipe.findFirst({
      where: { userId: user.id, title: { startsWith: "Receta " } },
      include: {
        ingredients: {
          include: {
            ingredient: { include: { variants: true, conversions: true } },
            variant: true,
            cookedVariant: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    expect(importedRecipe).not.toBeNull();
    expect(importedRecipe!.ingredients.length).toBeGreaterThan(0);

    const importedIngredient = importedRecipe!.ingredients[0].ingredient;
    expect(importedIngredient.variants.some((v) => v.name === "Cocinado")).toBe(
      true,
    );
    expect(
      importedIngredient.conversions.some((c) => c.unitName === "cucharada"),
    ).toBe(true);
    expect(importedIngredient.id).toBe(existingIngredient.id);
  });

  it.each([
    ["GLOBAL", "https://example.com/ingredient.jpg"],
    ["PRIVATE", "https://example.com/ingredient-updated.jpg"],
  ])("exports the ingredient image and only replaces it on own ingredients (%s)", async (status, expectedImage) => {
    const ingredientName = `Imagen ingrediente ${Date.now()}`;
    const imageUrl = "https://example.com/ingredient.jpg";
    const ingredient = await prisma.ingredient.create({
      data: {
        name: ingredientName,
        unit: "g",
        status,
        createdByUserId: status === "PRIVATE" ? user.id : null,
        imageUrl,
        variants: {
          create: [{ name: "Crudo", isDefault: true, weightFactor: 1 }],
        },
      },
    });

    const recipe = await recipeService.create(
      {
        title: `Receta con imagen ${Date.now()}`,
        servings: 2,
        imageUrl: "https://example.com/recipe.jpg",
        ingredients: [{ name: ingredientName, quantity: 200, unit: "g" }],
      },
      user.id,
    );

    const exported = await recipeService.exportJson([recipe.id], user.id);
    expect(exported[0].ingredients[0].imageUrl).toBe(imageUrl);

    const importedTitle = `Receta importada con imagen ${Date.now()}`;
    await recipeService.importFromJson(
      [
        {
          title: importedTitle,
          servings: 2,
          ingredients: [
            {
              name: ingredientName,
              quantity: 150,
              unit: "g",
              imageUrl: "https://example.com/ingredient-updated.jpg",
            },
          ],
        },
      ],
      user.id,
    );

    const latestIngredient = await prisma.ingredient.findUnique({
      where: { id: ingredient.id },
    });

    expect(latestIngredient?.imageUrl).toBe(expectedImage);
  });

  it("does not auto-create an ingredient unless the user explicitly chooses a new one", async () => {
    const title = `Receta sin resolver ${Date.now()}`;
    const ingredientName = `Ingrediente sin resolver ${Date.now()}`;

    await expect(
      recipeService.importFromJson(
        [
          {
            title,
            servings: 2,
            ingredients: [{ name: ingredientName, quantity: 200, unit: "g" }],
          },
        ],
        user.id,
      ),
    ).rejects.toThrow(/no existe y no se ha marcado como nuevo/i);

    const createdIngredient = await prisma.ingredient.findFirst({
      where: { name: { equals: ingredientName, mode: "insensitive" } },
    });
    expect(createdIngredient).toBeNull();
  });

  it("reuses the selected existing ingredient instead of creating a duplicate one", async () => {
    const targetName = `Huevo normal ${Date.now()}`;
    const existingIngredient = await prisma.ingredient.create({
      data: {
        name: targetName,
        unit: "ud",
        status: "GLOBAL",
        variants: {
          create: [{ name: "Crudo", isDefault: true, weightFactor: 1 }],
        },
      },
    });

    const payload = {
      title: `Huevo importado ${Date.now()}`,
      servings: 2,
      ingredients: [
        {
          name: "Huevo grande",
          quantity: 2,
          unit: "ud",
          variantName: "Crudo",
        },
      ],
    };

    const result = await recipeService.importFromJson([payload], user.id, {
      [`${payload.title}|0|huevo grande|new`]: {
        ingredientId: existingIngredient.id,
        name: targetName,
      },
    });

    expect(result.importedCount).toBe(1);

    const recipe = await prisma.recipe.findFirst({
      where: { userId: user.id, title: payload.title },
      include: {
        ingredients: { include: { ingredient: true } },
      },
    });

    expect(recipe).not.toBeNull();
    expect(recipe!.ingredients[0].ingredientId).toBe(existingIngredient.id);
    expect(recipe!.ingredients[0].ingredient.name).toBe(targetName);

    const count = await prisma.ingredient.count({
      where: { name: { contains: "Huevo grande", mode: "insensitive" } },
    });
    expect(count).toBe(0);
  });

  it("marks an unresolved ingredient as a review conflict even when there are no candidate matches", async () => {
    const review = await recipeService.reviewImportJson(
      [
        {
          title: `Leche importada ${Date.now()}`,
          servings: 2,
          ingredients: [{ name: "Leche condensada", quantity: 200, unit: "g" }],
        },
      ],
      user.id,
    );

    expect(review.needsReview).toBe(true);
    expect(review.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ingredientName: "Leche condensada",
          candidates: expect.any(Array),
        }),
      ]),
    );
  });

  it("reviews ingredients nested in components and child recipes before import", async () => {
    const review = await recipeService.reviewImportJson(
      [
        {
          title: `Receta anidada ${Date.now()}`,
          servings: 2,
          ingredients: [{ name: "Huevo", quantity: 2, unit: "ud" }],
          components: [
            {
              name: "Salsa",
              options: [
                {
                  name: "Salsa base",
                  ingredientName: "Leche condensada",
                  quantity: 200,
                  unit: "g",
                },
                {
                  name: "Receta interna",
                  recipe: {
                    title: `Subreceta ${Date.now()}`,
                    servings: 1,
                    ingredients: [
                      { name: "Pan rallado", quantity: 50, unit: "g" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
      user.id,
    );

    expect(review.needsReview).toBe(true);
    expect(review.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ingredientName: "Huevo" }),
        expect.objectContaining({ ingredientName: "Leche condensada" }),
        expect.objectContaining({ ingredientName: "Pan rallado" }),
      ]),
    );
  });

  it("does not reuse another user's private ingredient when importing by name", async () => {
    const ownerTwo = await createTestUser(
      `recipe_import_owner_2_${Date.now()}`,
    );
    const ownerFour = await createTestUser(
      `recipe_import_owner_4_${Date.now()}`,
    );

    try {
      const otherUserIngredient = await prisma.ingredient.create({
        data: {
          name: `Arroz importado ${Date.now()}`,
          unit: "g",
          status: "PRIVATE",
          createdByUserId: ownerFour.id,
          variants: {
            create: [{ name: "Crudo", isDefault: true, weightFactor: 1 }],
          },
        },
      });

      const review = await recipeService.reviewImportJson(
        [
          {
            title: `Receta de otro usuario ${Date.now()}`,
            servings: 2,
            ingredients: [
              { name: otherUserIngredient.name, quantity: 200, unit: "g" },
            ],
          },
        ],
        ownerTwo.id,
      );

      expect(review.needsReview).toBe(true);
      expect(
        review.conflicts.some(
          (c) => c.ingredientName === otherUserIngredient.name,
        ),
      ).toBe(true);

      await expect(
        recipeService.importFromJson(
          [
            {
              title: `Receta de otro usuario ${Date.now()}`,
              servings: 2,
              ingredients: [
                { name: otherUserIngredient.name, quantity: 200, unit: "g" },
              ],
            },
          ],
          ownerTwo.id,
        ),
      ).rejects.toThrow(
        /no existe y no se ha marcado como nuevo|no se ha marcado como nuevo/i,
      );
    } finally {
      await cleanupTestUser(ownerTwo.id);
      await cleanupTestUser(ownerFour.id);
    }
  });

  it("deduplicates the same ingredient name within the same recipe in review", async () => {
    const review = await recipeService.reviewImportJson(
      [
        {
          title: `Receta duplicada ${Date.now()}`,
          servings: 2,
          ingredients: [
            { name: "Huevo", quantity: 2, unit: "ud" },
            { name: "Huevo", quantity: 3, unit: "ud" },
          ],
        },
      ],
      user.id,
    );

    const filtered = review.conflicts.filter(
      (c) => c.ingredientName === "Huevo",
    );
    expect(filtered.length).toBe(1);
  });

  it("recommends catalog ingredients by relevant words regardless of order or modifiers", async () => {
    const suffix = Date.now();
    const mozzarella = await prisma.ingredient.create({
      data: {
        name: `Queso mozzarella especial ${suffix}`,
        unit: "g",
        status: "PRIVATE",
        createdByUserId: user.id,
      },
    });
    const parmesan = await prisma.ingredient.create({
      data: {
        name: `Queso parmesano especial ${suffix}`,
        unit: "g",
        status: "PRIVATE",
        createdByUserId: user.id,
      },
    });
    const salt = await prisma.ingredient.create({
      data: {
        name: `Sal especial ${suffix} fina`,
        unit: "g",
        status: "PRIVATE",
        createdByUserId: user.id,
      },
    });

    const importedNames = [
      `Mozzarella especial ${suffix} rallada`,
      `Queso parmesano especial ${suffix} rallado`,
      `Sal especial ${suffix}`,
    ];
    const review = await recipeService.reviewImportJson(
      [
        {
          title: `Receta recomendaciones ${suffix}`,
          ingredients: importedNames.map((name) => ({
            name,
            quantity: 10,
            unit: "g",
          })),
        },
      ],
      user.id,
    );

    const expectedIds = [mozzarella.id, parmesan.id, salt.id];
    importedNames.forEach((name, index) => {
      const conflict = review.conflicts.find(
        (candidate) => candidate.ingredientName === name,
      );
      expect(conflict?.candidates[0].id).toBe(expectedIds[index]);
    });
  });

  it("repairs missing or broken public images and rejects unsafe or incomplete data", async () => {
    const suffix = Date.now();
    const missingImageName = `Ingrediente sin imagen ${suffix}`;
    const missingNutritionName = `Ingrediente sin macros ${suffix}`;
    const brokenImageName = `Ingrediente con URL rota ${suffix}`;
    const privateImageName = `Ingrediente con URL privada ${suffix}`;

    await recipeService.importFromJson(
      [
        {
          title: `Receta sin imagen ${suffix}`,
          ingredients: [
            {
              ...completeIngredientInput(missingImageName),
              imageUrl: null,
            },
          ],
        },
      ],
      user.id,
      {
        [`Receta sin imagen ${suffix}|0|${missingImageName}|new`]: {
          name: missingImageName,
          createNew: true,
        },
      },
    );
    await expect(
      recipeService.importFromJson(
        [
          {
            title: `Receta sin macros ${suffix}`,
            ingredients: [
              {
                ...completeIngredientInput(missingNutritionName),
                variants: [
                  { name: "Crudo", isDefault: true, weightFactor: 1 },
                ],
              },
            ],
          },
        ],
        user.id,
        {
          [`Receta sin macros ${suffix}|0|${missingNutritionName}|new`]: {
            name: missingNutritionName,
            createNew: true,
          },
        },
      ),
    ).rejects.toThrow(/variante.*calories.*fiber/i);

    jest.mocked(global.fetch).mockResolvedValueOnce(
      ({
        status: 200,
        ok: true,
        headers: new Headers({ "content-type": "text/html" }),
        body: { cancel: jest.fn().mockResolvedValue(undefined) },
      }) as any,
    );
    await recipeService.importFromJson(
      [
        {
          title: `Receta con URL rota ${suffix}`,
          ingredients: [
            completeIngredientInput(brokenImageName, {
              imageUrl: `https://commons.wikimedia.org/wiki/Special:Redirect/file/Ground_meat_${suffix}.jpg`,
            }),
          ],
        },
      ],
      user.id,
      {
        [`Receta con URL rota ${suffix}|0|${brokenImageName}|new`]: {
          name: brokenImageName,
          createNew: true,
        },
      },
    );

    await expect(
      recipeService.importFromJson(
        [
          {
            title: `Receta con URL privada ${suffix}`,
            ingredients: [
              completeIngredientInput(privateImageName, {
                imageUrl: "https://127.0.0.1/image.jpg",
              }),
            ],
          },
        ],
        user.id,
        {
          [`Receta con URL privada ${suffix}|0|${privateImageName}|new`]: {
            name: privateImageName,
            createNew: true,
          },
        },
      ),
    ).rejects.toThrow(/dirección local o privada/i);

    const repairedIngredients = await prisma.ingredient.findMany({
      where: { name: { in: [missingImageName, brokenImageName] } },
      select: { imageUrl: true },
    });
    expect(repairedIngredients).toHaveLength(2);
    expect(
      repairedIngredients.every(
        (ingredient) =>
          ingredient.imageUrl ===
          "https://upload.wikimedia.org/fallback-ingredient.jpg",
      ),
    ).toBe(true);
    expect(
      await prisma.ingredient.count({
        where: { name: { in: [missingNutritionName, privateImageName] } },
      }),
    ).toBe(0);
  });

  it("rolls back nested recipes and ingredients when the package import fails", async () => {
    const suffix = Date.now();
    const parentTitle = `Paquete atómico ${suffix}`;
    const nestedTitle = `Subreceta atómica ${suffix}`;
    const nestedIngredientName = `Ingrediente subreceta ${suffix}`;
    const brokenIngredientName = `Ingrediente final roto ${suffix}`;
    const payload = {
      title: parentTitle,
      components: [
        {
          name: "Preparación casera",
          options: [
            {
              name: "Casera",
              isDefault: true,
              recipe: {
                title: nestedTitle,
                ingredients: [
                  completeIngredientInput(nestedIngredientName),
                ],
                components: [],
              },
            },
          ],
        },
        {
          name: "Producto final",
          options: [
            {
              ...completeIngredientInput(brokenIngredientName),
              name: "Producto roto",
              ingredientName: brokenIngredientName,
              isDefault: true,
              variants: [
                { name: "Crudo", isDefault: true, weightFactor: 1 },
              ],
            },
          ],
        },
      ],
    };

    await expect(
      recipeService.importFromJson([payload], user.id, {
        [`${nestedTitle}|0|${nestedIngredientName}|new`]: {
          name: nestedIngredientName,
          createNew: true,
        },
        [`${parentTitle}|0|${brokenIngredientName}|new`]: {
          name: brokenIngredientName,
          createNew: true,
        },
      }),
    ).rejects.toThrow(/variante.*calories.*fiber/i);

    expect(
      await prisma.recipe.count({
        where: { userId: user.id, title: { in: [parentTitle, nestedTitle] } },
      }),
    ).toBe(0);
    expect(
      await prisma.ingredient.count({
        where: {
          name: { in: [nestedIngredientName, brokenIngredientName] },
        },
      }),
    ).toBe(0);
  });

  it("asks once for an ingredient repeated across nested recipes and reuses that decision", async () => {
    const suffix = Date.now();
    const ingredientName = `Sal compartida ${suffix}`;
    const parentTitle = `Receta padre sal ${suffix}`;
    const childTitle = `Receta hija sal ${suffix}`;
    const payload = {
      title: parentTitle,
      imageUrl: "https://example.test/parent.jpg",
      ingredients: [
        completeIngredientInput(ingredientName, { quantity: 2 }),
      ],
      components: [
        {
          name: "Subreceta",
          recipe: {
            title: childTitle,
            imageUrl: "https://example.test/child.jpg",
            ingredients: [
              completeIngredientInput(ingredientName, { quantity: 1 }),
            ],
          },
        },
      ],
    };

    const review = await recipeService.reviewImportJson([payload], user.id);
    const saltConflicts = review.conflicts.filter(
      (conflict) => conflict.ingredientName === ingredientName,
    );
    expect(saltConflicts).toHaveLength(1);

    const result = await recipeService.importFromJson([payload], user.id, {
      [saltConflicts[0].key]: { name: ingredientName, createNew: true },
    });
    expect(result.importedCount).toBe(2);

    const importedRecipes = await prisma.recipe.findMany({
      where: { userId: user.id, title: { in: [parentTitle, childTitle] } },
      include: { ingredients: true },
    });
    expect(importedRecipes).toHaveLength(2);
    expect(
      new Set(
        importedRecipes.map(
          (recipe) => recipe.ingredients[0].ingredientId,
        ),
      ).size,
    ).toBe(1);
  });

  it("imports a single recipe JSON object only when the user explicitly chooses to create the ingredient", async () => {
    const payload = {
      id: 999999,
      title: `Albóndigas importadas ${Date.now()}`,
      description: "Receta importada a partir de un JSON individual",
      instructions: "1. Preparar\n2. Cocinar",
      servings: 4,
      cookTimeMinutes: 30,
      difficulty: "media",
      isPublic: true,
      ingredients: [
        completeIngredientInput("Carne picada", {
          quantity: 500,
          conversions: [{ unitName: "kg", gramsPerUnit: 1000 }],
        }),
      ],
      components: [],
    };

    const key = `${payload.title}|0|Carne picada|new`;
    const result = await recipeService.importFromJson([payload], user.id, {
      [key]: { name: "Carne picada", createNew: true },
    });

    expect(result.importedCount).toBe(1);
    expect(result.skipped).toEqual([]);

    const recipe = await prisma.recipe.findFirst({
      where: { userId: user.id, title: payload.title },
    });
    expect(recipe).not.toBeNull();

    const ingredient = await prisma.ingredient.findFirst({
      where: { name: { equals: "Carne picada", mode: "insensitive" } },
      include: { variants: true, conversions: true },
    });
    expect(ingredient).not.toBeNull();
    expect(ingredient?.unit).toBe("g");
    expect(ingredient?.variants.some((v) => v.name === "Crudo")).toBe(true);
    expect(ingredient?.conversions.some((c) => c.unitName === "kg")).toBe(true);
  });

  it("links a newly created private ingredient to the imported recipe", async () => {
    const suffix = Date.now();
    const ingredientName = `Azúcar importado ${suffix}`;
    const title = `Receta azúcar ${suffix}`;

    await recipeService.importFromJson(
      [
        {
          title,
          servings: 2,
          ingredients: [
            completeIngredientInput(ingredientName, { quantity: 70 }),
          ],
        },
      ],
      user.id,
      {
        [`${title}|0|${ingredientName}|new`]: {
          name: ingredientName,
          createNew: true,
        },
      },
    );

    const ingredient = await prisma.ingredient.findFirst({
      where: { name: ingredientName, createdByUserId: user.id },
    });
    const recipe = await prisma.recipe.findFirst({
      where: { title, userId: user.id },
      include: { ingredients: true },
    });

    expect(ingredient?.status).toBe("PRIVATE");
    expect(recipe?.ingredients).toHaveLength(1);
    expect(recipe?.ingredients[0].ingredientId).toBe(ingredient?.id);
  });

  it("keeps component ingredients out of the recipe ingredient list and resolves them separately", async () => {
    const suffix = Date.now();
    const ingredientName = `Azúcar componente ${suffix}`;
    const title = `Receta componente ${suffix}`;
    const ingredient = await prisma.ingredient.create({
      data: {
        name: ingredientName,
        unit: "g",
        status: "GLOBAL",
        variants: {
          create: [{ name: "Crudo", isDefault: true, weightFactor: 1 }],
        },
      },
    });

    await recipeService.importFromJson(
      [
        {
          title,
          servings: 2,
          ingredients: [{ name: ingredientName, quantity: 70, unit: "g" }],
          components: [
            {
              name: "Cobertura",
              options: [
                {
                  name: "Con azúcar",
                  ingredientName,
                  quantity: 10,
                  unit: "g",
                },
              ],
            },
          ],
        },
      ],
      user.id,
    );

    const recipe = await prisma.recipe.findFirst({
      where: { title, userId: user.id },
      include: {
        ingredients: true,
        components: { include: { options: true } },
      },
    });

    expect(recipe?.ingredients).toHaveLength(1);
    expect(recipe?.ingredients[0].ingredientId).toBe(ingredient.id);
    expect(recipe?.components[0].options[0].ingredientId).toBe(ingredient.id);
  });

  it("uses the declared g/ml base unit and normalizes localized difficulty", async () => {
    const suffix = Date.now();
    const ingredientName = `Ajo base import ${suffix}`;
    const title = `Receta base import ${suffix}`;

    await recipeService.importFromJson(
      [
        {
          title,
          servings: 2,
          difficulty: "fácil",
          isPublic: false,
          imageUrl: null,
          ingredients: [
            completeIngredientInput(ingredientName, {
              quantity: 2,
              unit: "diente",
              conversions: [{ unitName: "diente", gramsPerUnit: 5 }],
            }),
          ],
        },
      ],
      user.id,
      {
        [`${title}|0|${ingredientName}|new`]: {
          name: ingredientName,
          createNew: true,
        },
      },
    );

    const ingredient = await prisma.ingredient.findFirst({
      where: { name: ingredientName, createdByUserId: user.id },
    });
    const recipe = await prisma.recipe.findFirst({
      where: { title, userId: user.id },
    });

    expect(ingredient?.unit).toBe("g");
    expect(ingredient?.imageUrl).toBe("https://example.test/ingredient.jpg");
    expect(recipe?.difficulty).toBe("easy");
    expect(recipe?.isPublic).toBe(false);
    expect(recipe?.imageUrl).toBeNull();
  });

  it("rejects unsupported difficulty values before creating import data", async () => {
    const suffix = Date.now();
    const ingredientName = `Ingrediente dificultad ${suffix}`;

    await expect(
      recipeService.importFromJson(
        [
          {
            title: `Receta dificultad ${suffix}`,
            difficulty: "muy fácil",
            ingredients: [{ name: ingredientName, quantity: 100, unit: "g" }],
          },
        ],
        user.id,
        {
          [`Receta dificultad ${suffix}|0|${ingredientName}|new`]: {
            name: ingredientName,
            createNew: true,
          },
        },
      ),
    ).rejects.toThrow(/easy, medium o hard/i);

    const ingredient = await prisma.ingredient.findFirst({
      where: { name: ingredientName, createdByUserId: user.id },
    });
    expect(ingredient).toBeNull();
  });

  it("imports the minimal and advanced v1 contract fixtures after explicit review", async () => {
    const fixtures = createRecipeImportContractFixtures(String(Date.now()));
    const recipes = [fixtures.minimal, fixtures.advanced];
    const review = await recipeService.reviewImportJson(recipes, user.id);
    const resolutions = Object.fromEntries(
      review.conflicts.map((conflict) => [
        conflict.key,
        { name: conflict.ingredientName, createNew: true },
      ]),
    );

    expect(review.needsReview).toBe(true);
    expect(review.conflicts).toHaveLength(5);

    const result = await recipeService.importFromJson(
      recipes,
      user.id,
      resolutions,
    );
    expect(result.importedCount).toBe(3);

    const imported = await prisma.recipe.findMany({
      where: {
        userId: user.id,
        title: { in: [fixtures.minimal.title, fixtures.advanced.title] },
      },
      include: {
        ingredients: { include: { ingredient: true } },
        components: { include: { options: true } },
      },
    });
    const minimal = imported.find((recipe) => recipe.title === fixtures.minimal.title);
    const advanced = imported.find((recipe) => recipe.title === fixtures.advanced.title);

    expect(minimal?.isPublic).toBe(false);
    expect(minimal?.imageUrl).toBeNull();
    expect(minimal?.ingredients[0].ingredient.status).toBe("PRIVATE");
    expect(advanced?.components).toHaveLength(2);
    expect(advanced?.components[0].options[0].ingredientId).not.toBeNull();
    expect(advanced?.components[1].options[0].recipeId).not.toBeNull();
  });

  it("does not overwrite catalog metadata when reusing an ingredient", async () => {
    const suffix = Date.now();
    const ingredientName = `Ingrediente protegido ${suffix}`;
    const ingredient = await prisma.ingredient.create({
      data: {
        name: ingredientName,
        unit: "g",
        imageUrl: "https://example.com/original.jpg",
        status: "GLOBAL",
        variants: {
          create: [
            {
              name: "Crudo",
              isDefault: true,
              weightFactor: 1,
              calories: 100,
            },
          ],
        },
        conversions: {
          create: [{ unitName: "cucharada", gramsPerUnit: 10 }],
        },
      },
    });

    await recipeService.importFromJson(
      [
        {
          title: `Receta protegida ${suffix}`,
          ingredients: [
            {
              name: ingredientName,
              quantity: 2,
              unit: "cucharada",
              imageUrl: "https://example.com/generated.jpg",
              variants: [
                {
                  name: "Crudo",
                  isDefault: true,
                  weightFactor: 2,
                  calories: 999,
                },
              ],
              conversions: [{ unitName: "cucharada", gramsPerUnit: 99 }],
            },
          ],
        },
      ],
      user.id,
    );

    const preserved = await prisma.ingredient.findUnique({
      where: { id: ingredient.id },
      include: { variants: true, conversions: true },
    });
    expect(preserved?.imageUrl).toBe("https://example.com/original.jpg");
    expect(preserved?.variants[0].calories).toBe(100);
    expect(preserved?.variants[0].weightFactor).toBe(1);
    expect(preserved?.conversions[0].gramsPerUnit).toBe(10);
  });
});
