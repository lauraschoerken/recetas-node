import { Prisma } from "@prisma/client";

export function visibleIngredientWhere(userId?: number): Prisma.IngredientWhereInput {
  return {
    OR: [
      { status: "GLOBAL" },
      ...(userId === undefined ? [] : [{ createdByUserId: userId }]),
      { recipes: { some: { recipe: { isPublic: true } } } },
      { componentOptions: { some: { component: { recipe: { isPublic: true } } } } },
    ],
  };
}
