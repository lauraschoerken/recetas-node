import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const apply = process.argv.includes("--apply");

type CanonicalFood = {
  name: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  gramsPerUnit: number;
};

const canonicalParts: Record<"clara" | "yema", CanonicalFood> = {
  clara: {
    name: "Clara de huevo",
    calories: 52,
    protein: 10.9,
    carbs: 0.73,
    fat: 0.17,
    fiber: 0,
    gramsPerUnit: 35,
  },
  yema: {
    name: "Yema de huevo",
    calories: 322,
    protein: 15.86,
    carbs: 3.59,
    fat: 26.54,
    fiber: 0,
    gramsPerUnit: 20,
  },
};

async function ensurePart(tx: any, food: CanonicalFood) {
  let ingredient = await tx.ingredient.findFirst({
    where: { name: { equals: food.name, mode: "insensitive" }, status: "GLOBAL" },
  });
  if (!ingredient) {
    ingredient = await tx.ingredient.create({
      data: {
        name: food.name,
        unit: "g",
        preferredUnit: "unidad",
        status: "GLOBAL",
      },
    });
  } else if (ingredient.unit !== "g" || ingredient.preferredUnit !== "unidad") {
    ingredient = await tx.ingredient.update({
      where: { id: ingredient.id },
      data: { unit: "g", preferredUnit: "unidad" },
    });
  }

  let variant = await tx.ingredientVariant.findFirst({
    where: { ingredientId: ingredient.id, isDefault: true },
  });
  if (!variant) {
    variant = await tx.ingredientVariant.create({
      data: {
        ingredientId: ingredient.id,
        name: "Crudo",
        isDefault: true,
        calories: food.calories,
        protein: food.protein,
        carbs: food.carbs,
        fat: food.fat,
        fiber: food.fiber,
      },
    });
  }
  await tx.unitConversion.upsert({
    where: { ingredientId_unitName: { ingredientId: ingredient.id, unitName: "unidad" } },
    create: { ingredientId: ingredient.id, unitName: "unidad", gramsPerUnit: food.gramsPerUnit },
    update: { gramsPerUnit: food.gramsPerUnit },
  });
  return { ingredient, variant };
}

const normalizeName = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();

async function consolidateRawEggVariants(tx: any, eggId: number) {
  const allVariants = await tx.ingredientVariant.findMany({
    where: { ingredientId: eggId },
    orderBy: { id: "asc" },
  });
  const legacyNames = new Set(["crudo", "crudo (m)", "crudo sin cascara"]);
  const candidates = allVariants.filter((variant: { name: string }) =>
    legacyNames.has(normalizeName(variant.name)),
  );
  if (candidates.length === 0) return { canonicalId: null, mergedIds: [] as number[] };

  const canonical =
    candidates.find((variant: { name: string }) => normalizeName(variant.name) === "crudo") ??
    candidates[0];
  if (canonical.name !== "Crudo") {
    await tx.ingredientVariant.update({
      where: { id: canonical.id },
      data: { name: "Crudo", isDefault: true },
    });
  } else if (!canonical.isDefault) {
    await tx.ingredientVariant.update({
      where: { id: canonical.id },
      data: { isDefault: true },
    });
  }

  const duplicates = candidates.filter((variant: { id: number }) => variant.id !== canonical.id);
  for (const duplicate of duplicates) {
    await tx.recipeIngredient.updateMany({
      where: { variantId: duplicate.id },
      data: { variantId: canonical.id },
    });
    await tx.recipeIngredient.updateMany({
      where: { cookedVariantId: duplicate.id },
      data: { cookedVariantId: canonical.id },
    });
    await tx.recipeComponentOption.updateMany({
      where: { variantId: duplicate.id },
      data: { variantId: canonical.id },
    });
    await tx.recipeComponentOption.updateMany({
      where: { cookedVariantId: duplicate.id },
      data: { cookedVariantId: canonical.id },
    });
    await tx.homeItem.updateMany({
      where: { variantId: duplicate.id },
      data: { variantId: canonical.id },
    });
    await tx.ingredientProposal.updateMany({
      where: { variantId: duplicate.id },
      data: { variantId: canonical.id },
    });

    const overrides = await tx.ingredientVariantUserOverride.findMany({
      where: { variantId: duplicate.id },
    });
    for (const override of overrides) {
      const existing = await tx.ingredientVariantUserOverride.findUnique({
        where: {
          userId_variantId: { userId: override.userId, variantId: canonical.id },
        },
      });
      if (existing) {
        await tx.ingredientVariantUserOverride.delete({ where: { id: override.id } });
      } else {
        await tx.ingredientVariantUserOverride.update({
          where: { id: override.id },
          data: { variantId: canonical.id },
        });
      }
    }
    await tx.ingredientVariant.delete({ where: { id: duplicate.id } });
  }
  return { canonicalId: canonical.id, mergedIds: duplicates.map((variant: { id: number }) => variant.id) };
}

async function consolidateEggSizeUnit(
  tx: any,
  eggId: number,
  canonicalUnit: string,
  aliases: string[],
) {
  const units = [...new Set([...aliases, canonicalUnit])];
  await tx.recipeIngredient.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });
  await tx.recipeComponentOption.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });
  await tx.shoppingItem.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });
  await tx.homeItem.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });
  await tx.weekPlan.updateMany({
    where: { ingredientId: eggId, ingredientUnit: { in: units } },
    data: { ingredientUnit: canonicalUnit },
  });
  await tx.shoppingOverride.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });
  await tx.ingredientMinThreshold.updateMany({
    where: { ingredientId: eggId, unit: { in: units } },
    data: { unit: canonicalUnit },
  });

  const userConversions = await tx.ingredientConversionUserOverride.findMany({
    where: { ingredientId: eggId, unitName: { in: units } },
  });
  for (const conversion of userConversions) {
    if (conversion.unitName === canonicalUnit) continue;
    await tx.ingredientConversionUserOverride.upsert({
      where: {
        userId_ingredientId_unitName: {
          userId: conversion.userId,
          ingredientId: eggId,
          unitName: canonicalUnit,
        },
      },
      create: {
        userId: conversion.userId,
        ingredientId: eggId,
        unitName: canonicalUnit,
        gramsPerUnit: conversion.gramsPerUnit,
      },
      update: {},
    });
    await tx.ingredientConversionUserOverride.delete({ where: { id: conversion.id } });
  }
  await tx.unitConversion.deleteMany({
    where: {
      ingredientId: eggId,
      unitName: { in: units.filter((unit) => unit !== canonicalUnit) },
    },
  });
}

async function main() {
  const egg = await prisma.ingredient.findFirst({
    where: { name: { equals: "Huevo", mode: "insensitive" }, status: "GLOBAL" },
    include: { variants: true, conversions: true },
  });
  if (!egg) {
    console.log(JSON.stringify({ applied: false, reason: "No existe el ingrediente global Huevo" }, null, 2));
    return;
  }

  const legacyUnits = {
    clara: ["clara", "claras"],
    yema: ["yema", "yemas"],
  } as const;
  const countAffected = async (units: readonly string[]) => {
    const unitFilter = { in: [...units] };
    const [recipes, options, shopping, home, plans, overrides, thresholds, userConversions] =
      await Promise.all([
        prisma.recipeIngredient.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.recipeComponentOption.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.shoppingItem.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.homeItem.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.weekPlan.count({ where: { ingredientId: egg.id, ingredientUnit: unitFilter } }),
        prisma.shoppingOverride.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.ingredientMinThreshold.count({ where: { ingredientId: egg.id, unit: unitFilter } }),
        prisma.ingredientConversionUserOverride.count({
          where: { ingredientId: egg.id, unitName: unitFilter },
        }),
      ]);
    return { recipes, options, shopping, home, plans, overrides, thresholds, userConversions };
  };
  const [whites, yolks] = await Promise.all([
    countAffected(legacyUnits.clara),
    countAffected(legacyUnits.yema),
  ]);
  const report = {
    eggId: egg.id,
    currentBaseUnit: egg.unit,
    legacyConversions: egg.conversions
      .filter((conversion) => ["clara", "claras", "yema", "yemas"].includes(conversion.unitName.toLowerCase()))
      .map((conversion) => ({ id: conversion.id, unitName: conversion.unitName, gramsPerUnit: conversion.gramsPerUnit })),
    affected: { whites, yolks },
    rawEggVariants: egg.variants.map((variant) => ({ id: variant.id, name: variant.name })),
    applied: apply,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!apply) {
    console.log("Simulación terminada. Ejecuta con --apply después de revisar el informe y hacer backup.");
    return;
  }

  await prisma.$transaction(async (tx) => {
    const white = await ensurePart(tx, canonicalParts.clara);
    const yolk = await ensurePart(tx, canonicalParts.yema);
    await tx.ingredient.update({
      where: { id: egg.id },
      data: { unit: "g", preferredUnit: "unidad" },
    });
    await consolidateRawEggVariants(tx, egg.id);

    const migratePart = async (
      units: string[],
      target: { ingredient: { id: number }; variant: { id: number } },
    ) => {
      const homeItems = await tx.homeItem.findMany({
        where: { ingredientId: egg.id, unit: { in: units } },
        select: { id: true },
      });
      await tx.recipeIngredient.updateMany({
        where: { ingredientId: egg.id, unit: { in: units } },
        data: {
          ingredientId: target.ingredient.id,
          unit: "unidad",
          variantId: target.variant.id,
          cookedVariantId: null,
        },
      });
      await tx.recipeComponentOption.updateMany({
        where: { ingredientId: egg.id, unit: { in: units } },
        data: {
          ingredientId: target.ingredient.id,
          unit: "unidad",
          variantId: target.variant.id,
          cookedVariantId: null,
        },
      });
      await tx.shoppingItem.updateMany({
        where: { ingredientId: egg.id, unit: { in: units } },
        data: { ingredientId: target.ingredient.id, unit: "unidad" },
      });
      await tx.homeItem.updateMany({
        where: { ingredientId: egg.id, unit: { in: units } },
        data: {
          ingredientId: target.ingredient.id,
          unit: "unidad",
          variantId: target.variant.id,
        },
      });
      if (homeItems.length > 0) {
        await tx.homeItemHistory.updateMany({
          where: { homeItemId: { in: homeItems.map((item: { id: number }) => item.id) }, unit: { in: units } },
          data: { unit: "unidad" },
        });
      }
      await tx.weekPlan.updateMany({
        where: { ingredientId: egg.id, ingredientUnit: { in: units } },
        data: { ingredientId: target.ingredient.id, ingredientUnit: "unidad" },
      });

      const shoppingOverrides = await tx.shoppingOverride.findMany({
        where: { ingredientId: egg.id, unit: { in: units } },
      });
      for (const override of shoppingOverrides) {
        const existing = await tx.shoppingOverride.findUnique({
          where: {
            userId_ingredientId: {
              userId: override.userId,
              ingredientId: target.ingredient.id,
            },
          },
        });
        if (existing) {
          await tx.shoppingOverride.update({
            where: { id: existing.id },
            data: { quantity: override.quantity, unit: "unidad" },
          });
          await tx.shoppingOverride.delete({ where: { id: override.id } });
        } else {
          await tx.shoppingOverride.update({
            where: { id: override.id },
            data: { ingredientId: target.ingredient.id, unit: "unidad" },
          });
        }
      }

      const thresholds = await tx.ingredientMinThreshold.findMany({
        where: { ingredientId: egg.id, unit: { in: units } },
      });
      for (const threshold of thresholds) {
        const existing = await tx.ingredientMinThreshold.findFirst({
          where: {
            ingredientId: target.ingredient.id,
            householdId: threshold.householdId,
            userId: threshold.userId,
          },
        });
        if (existing) {
          await tx.ingredientMinThreshold.update({
            where: { id: existing.id },
            data: { minQuantity: threshold.minQuantity, unit: "unidad" },
          });
          await tx.ingredientMinThreshold.delete({ where: { id: threshold.id } });
        } else {
          await tx.ingredientMinThreshold.update({
            where: { id: threshold.id },
            data: { ingredientId: target.ingredient.id, unit: "unidad" },
          });
        }
      }

      const conversionOverrides = await tx.ingredientConversionUserOverride.findMany({
        where: { ingredientId: egg.id, unitName: { in: units } },
      });
      for (const override of conversionOverrides) {
        await tx.ingredientConversionUserOverride.upsert({
          where: {
            userId_ingredientId_unitName: {
              userId: override.userId,
              ingredientId: target.ingredient.id,
              unitName: "unidad",
            },
          },
          create: {
            userId: override.userId,
            ingredientId: target.ingredient.id,
            unitName: "unidad",
            gramsPerUnit: override.gramsPerUnit,
          },
          update: { gramsPerUnit: override.gramsPerUnit },
        });
        await tx.ingredientConversionUserOverride.delete({ where: { id: override.id } });
      }
    };

    await migratePart(["clara", "claras"], white);
    await migratePart(["yema", "yemas"], yolk);

    const canonicalEggUnits = [
      ["unidad", 60],
      ["unidad M", 60],
      ["unidad L", 70],
      ["unidad XL", 80],
    ] as const;
    await consolidateEggSizeUnit(tx, egg.id, "unidad M", [
      "unidad (M)",
      "unidad (m)",
      "unidad m",
      "Unidad (M)",
      "Unidad M",
    ]);
    await consolidateEggSizeUnit(tx, egg.id, "unidad L", ["unidad (L)", "unidad l", "Unidad L"]);
    await consolidateEggSizeUnit(tx, egg.id, "unidad XL", [
      "unidad (XL)",
      "unidad xl",
      "Unidad XL",
    ]);
    for (const [unitName, gramsPerUnit] of canonicalEggUnits) {
      await tx.unitConversion.upsert({
        where: { ingredientId_unitName: { ingredientId: egg.id, unitName } },
        create: { ingredientId: egg.id, unitName, gramsPerUnit },
        update: { gramsPerUnit },
      });
    }
    await tx.unitConversion.deleteMany({
      where: {
        ingredientId: egg.id,
        unitName: { in: ["clara", "claras", "yema", "yemas"] },
      },
    });
  });
  console.log("Migración aplicada. Ejecuta las pruebas de macros, compra, inventario y plan semanal.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
