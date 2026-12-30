import { Prisma, PrismaClient } from "@prisma/client";
import { recipeService } from "../../src/services/recipe.service";

const prisma = new PrismaClient();
const apply = process.argv.includes("--apply");

async function main() {
  const [recipesWithoutRevision, optionsWithoutSnapshot, plansWithoutSnapshot] = await Promise.all([
    prisma.recipe.count({ where: { status: "ACTIVE", revisions: { none: {} } } }),
    prisma.recipeComponentOption.count({
      where: { recipeId: { not: null }, recipeSnapshot: { equals: Prisma.DbNull } },
    }),
    prisma.weekPlan.count({
      where: { recipeId: { not: null }, recipeSnapshot: { equals: Prisma.DbNull } },
    }),
  ]);

  console.log(
    JSON.stringify(
      { apply, recipesWithoutRevision, optionsWithoutSnapshot, plansWithoutSnapshot },
      null,
      2,
    ),
  );
  if (!apply) {
    console.log("Simulación terminada. Ejecuta con --apply después de revisar el informe y hacer backup.");
    return;
  }

  const recipes = await prisma.recipe.findMany({
    where: { status: "ACTIVE", revisions: { none: {} } },
    select: { id: true, userId: true },
    orderBy: { id: "asc" },
  });
  for (const recipe of recipes) {
    const snapshot = await recipeService.getById(recipe.id, recipe.userId, "ADMIN");
    if (!snapshot) continue;
    await prisma.recipeRevision.create({
      data: {
        recipeId: recipe.id,
        version: 1,
        snapshot: JSON.parse(JSON.stringify(snapshot)) as Prisma.InputJsonValue,
      },
    });
  }

  const options = await prisma.recipeComponentOption.findMany({
    where: { recipeId: { not: null }, recipeSnapshot: { equals: Prisma.DbNull } },
    select: { id: true, recipeId: true },
  });
  for (const option of options) {
    const revision = await prisma.recipeRevision.findFirst({
      where: { recipeId: option.recipeId! },
      orderBy: { version: "desc" },
    });
    if (!revision) continue;
    if (revision.snapshot === null) continue;
    const snapshot = JSON.parse(JSON.stringify(revision.snapshot)) as Prisma.InputJsonValue;
    await prisma.recipeComponentOption.update({
      where: { id: option.id },
      data: { pinnedRevisionId: revision.id, recipeSnapshot: snapshot },
    });
  }

  const plans = await prisma.weekPlan.findMany({
    where: { recipeId: { not: null }, recipeSnapshot: { equals: Prisma.DbNull } },
    select: { id: true, recipeId: true },
  });
  for (const plan of plans) {
    const revision = await prisma.recipeRevision.findFirst({
      where: { recipeId: plan.recipeId! },
      orderBy: { version: "desc" },
    });
    if (!revision) continue;
    if (revision.snapshot === null) continue;
    const snapshot = JSON.parse(JSON.stringify(revision.snapshot)) as Prisma.InputJsonValue;
    await prisma.weekPlan.update({
      where: { id: plan.id },
      data: { recipeSnapshot: snapshot },
    });
  }

  console.log(`Backfill completado: ${recipes.length} recetas, ${options.length} componentes y ${plans.length} planes revisados.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
