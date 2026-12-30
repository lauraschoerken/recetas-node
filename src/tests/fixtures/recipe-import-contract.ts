export const RECIPE_IMPORT_CONTRACT_VERSION = "1.0";

const completeNutritionVariant = (name: string) => ({
  name,
  isDefault: true,
  weightFactor: 1,
  calories: 100,
  protein: 5,
  carbs: 10,
  fat: 4,
  fiber: 2,
});

export function createRecipeImportContractFixtures(suffix: string) {
  const ingredientImageUrl = "https://example.test/ingredient.jpg";
  const minimalIngredientName = `Ingrediente mínimo contrato ${suffix}`;
  const riceName = `Arroz contrato ${suffix}`;
  const vegetablesName = `Verduras contrato ${suffix}`;
  const sesameName = `Sésamo contrato ${suffix}`;
  const sauceIngredientName = `Tomate subreceta contrato ${suffix}`;

  return {
    minimal: {
      title: `Receta mínima contrato ${suffix}`,
      description: "Fixture mínima del contrato de importación MealAgenda.",
      instructions: "1. Preparar.\n---\n2. Cocinar y servir.",
      cookTimeMinutes: 20,
      difficulty: "easy",
      servings: 2,
      isPublic: false,
      imageUrl: null,
      customCalories: null,
      customProtein: null,
      customCarbs: null,
      customFat: null,
      customFiber: null,
      ingredients: [
        {
          name: minimalIngredientName,
          quantity: 200,
          unit: "g",
          ingredientBaseUnit: "g",
          variantName: "Crudo",
          imageUrl: ingredientImageUrl,
          variants: [completeNutritionVariant("Crudo")],
          conversions: [],
        },
      ],
      components: [],
    },
    advanced: {
      title: `Receta avanzada contrato ${suffix}`,
      description: "Fixture avanzada con conversión y componente simple.",
      instructions: "1. Preparar.\n---\n2. Cocinar.\n---\n3. Montar.",
      cookTimeMinutes: 35,
      difficulty: "medium",
      servings: 2,
      isPublic: false,
      imageUrl: null,
      customCalories: null,
      customProtein: null,
      customCarbs: null,
      customFat: null,
      customFiber: null,
      ingredients: [
        {
          name: riceName,
          quantity: 300,
          unit: "g",
          ingredientBaseUnit: "g",
          variantName: "Cocido",
          imageUrl: ingredientImageUrl,
          variants: [completeNutritionVariant("Cocido")],
          conversions: [{ unitName: "taza cocida", gramsPerUnit: 185 }],
        },
        {
          name: vegetablesName,
          quantity: 250,
          unit: "g",
          ingredientBaseUnit: "g",
          variantName: "Crudo",
          imageUrl: ingredientImageUrl,
          variants: [completeNutritionVariant("Crudo")],
          conversions: [],
        },
      ],
      components: [
        {
          name: "Topping opcional",
          sortOrder: 0,
          isOptional: true,
          defaultEnabled: false,
          options: [
            {
              name: "Semillas",
              isDefault: true,
              ingredientName: sesameName,
              quantity: 10,
              unit: "g",
              ingredientBaseUnit: "g",
              variantName: "Crudo",
              imageUrl: ingredientImageUrl,
              variants: [completeNutritionVariant("Crudo")],
              conversions: [],
            },
            {
              name: "Sin topping",
              isDefault: false,
              ingredientName: null,
              quantity: null,
              unit: null,
              variantName: null,
            },
          ],
        },
        {
          name: "Salsa casera",
          sortOrder: 1,
          isOptional: false,
          defaultEnabled: true,
          recipe: {
            title: `Salsa casera contrato ${suffix}`,
            description: "Subreceta privada incluida sin identificadores.",
            instructions: "1. Cocinar el tomate hasta que espese.",
            cookTimeMinutes: 20,
            difficulty: "easy",
            servings: 2,
            isPublic: false,
            imageUrl: null,
            customCalories: null,
            customProtein: null,
            customCarbs: null,
            customFat: null,
            customFiber: null,
            ingredients: [
              {
                name: sauceIngredientName,
                quantity: 200,
                unit: "g",
                ingredientBaseUnit: "g",
                variantName: "Triturado",
                imageUrl: ingredientImageUrl,
                variants: [completeNutritionVariant("Triturado")],
                conversions: [],
              },
            ],
            components: [],
          },
        },
      ],
    },
    names: {
      minimalIngredientName,
      riceName,
      vegetablesName,
      sesameName,
      sauceIngredientName,
    },
  };
}
