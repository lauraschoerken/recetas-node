import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/**
 * Reutiliza un ingrediente público o propio con ese nombre. Si no existe, lo
 * crea privado para quien lo escribe, o público si es admin.
 */
export async function findOrCreateIngredient(
  name: string,
  unit: string,
  userId: number,
  userRole?: string,
) {
  const trimmed = name.trim();
  if (!trimmed) {
    throw { httpCode: 400, message: "El ingrediente necesita un nombre" };
  }
  const normalizedName =
    trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();

  const matches = await prisma.ingredient.findMany({
    where: {
      name: { equals: normalizedName, mode: "insensitive" },
      OR: [{ status: "GLOBAL" }, { createdByUserId: userId }],
    },
    include: { variants: true },
    orderBy: { id: "asc" },
  });
  const existing =
    matches.find((ingredient) => ingredient.status === "GLOBAL") ?? matches[0];
  if (existing) {
    if (existing.variants.length === 0) {
      // Si existe pero no tiene variantes, crear la variante por defecto
      await prisma.ingredientVariant.create({
        data: { name: "Crudo", isDefault: true, ingredientId: existing.id },
      });
    }
    return existing;
  }

  return prisma.ingredient.create({
    data: {
      name: normalizedName,
      unit: unit === "g" || unit === "ml" ? unit : "g",
      status: userRole === "ADMIN" ? "GLOBAL" : "PRIVATE",
      createdByUserId: userId,
      variants: { create: { name: "Crudo", isDefault: true } },
    },
    include: { variants: true },
  });
}
