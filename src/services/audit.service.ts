import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const RETENTION_DAYS = 365;

const normalize = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

const paging = (page?: number, pageSize?: number) => {
  const size = Math.min(100, Math.max(1, Number(pageSize) || 30));
  return { take: size, skip: (Math.max(1, Number(page) || 1) - 1) * size };
};

export class AuditService {
  /** Un año de historial. No hay tarea programada: se limpia al arrancar y al consultarlo. */
  purge() {
    return prisma.auditEvent.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - RETENTION_DAYS * 86_400_000) } },
    });
  }

  async history(filter: { type?: string; entityId?: number; page?: number; pageSize?: number }) {
    await this.purge();
    const where = {
      ...(filter.type && { entityType: filter.type }),
      ...(filter.entityId && { entityId: Number(filter.entityId) }),
    };
    const [events, total] = await Promise.all([
      prisma.auditEvent.findMany({ where, orderBy: { id: "desc" }, ...paging(filter.page, filter.pageSize) }),
      prisma.auditEvent.count({ where }),
    ]);
    const actors = await this.names(events.map((event) => event.actorId));
    return {
      total,
      items: events.map(({ txId: _txId, ...event }) => ({
        ...event,
        actorName: event.actorId ? (actors.get(event.actorId) ?? null) : null,
      })),
    };
  }

  private async names(ids: Array<number | null>) {
    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set(ids.filter((id): id is number => id !== null))] } },
      select: { id: true, name: true },
    });
    return new Map(users.map((user) => [user.id, user.name]));
  }

  /** Lo último creado, recetas e ingredientes juntos. */
  async recent(limit = 30) {
    const take = Math.min(100, Math.max(1, Number(limit) || 30));
    const [recipes, ingredients] = await Promise.all([
      prisma.recipe.findMany({
        orderBy: { createdAt: "desc" },
        take,
        select: { id: true, title: true, userId: true, status: true, isPublic: true, createdAt: true, updatedAt: true },
      }),
      prisma.ingredient.findMany({
        orderBy: { createdAt: "desc" },
        take,
        select: { id: true, name: true, createdByUserId: true, status: true, createdAt: true, updatedAt: true },
      }),
    ]);
    const rows = [
      ...recipes.map((item) => ({
        type: "recipe",
        id: item.id,
        name: item.title,
        creatorId: item.userId as number | null,
        status: item.status === "ACTIVE" ? (item.isPublic ? "PUBLIC" : "PRIVATE") : item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
      ...ingredients.map((item) => ({
        type: "ingredient",
        id: item.id,
        name: item.name,
        creatorId: item.createdByUserId,
        status: item.status,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      })),
    ]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, take);
    const creators = await this.names(rows.map((row) => row.creatorId));
    return rows.map((row) => ({ ...row, creatorName: row.creatorId ? (creators.get(row.creatorId) ?? null) : null }));
  }

  /** Solo lee: no corrige, no borra y no consulta direcciones externas. */
  async recipeQuality(filter: { issue?: string; page?: number; pageSize?: number }) {
    const macros = { calories: true, protein: true, carbs: true, fat: true, fiber: true } as const;
    const line = {
      select: {
        ingredientId: true,
        variantId: true,
        variant: { select: macros },
        ingredient: { select: { variants: { select: { isDefault: true, ...macros } } } },
      },
    } as const;
    const [recipes, dismissals] = await Promise.all([
      prisma.recipe.findMany({
        where: { status: "ACTIVE" },
        select: {
          id: true,
          title: true,
          userId: true,
          imageUrl: true,
          instructions: true,
          customCalories: true,
          ingredients: line,
          components: { select: { options: { select: { recipeId: true, ...line.select } } } },
        },
        orderBy: { id: "desc" },
      }),
      prisma.auditDismissal.findMany({ where: { entityType: "recipe" } }),
    ]);
    const dismissed = new Set(dismissals.map((item) => `${item.entityId}:${item.rule}`));
    const titles = new Map<string, number>();
    const titleKey = (item: { userId: number; title: string }) => `${item.userId}:${normalize(item.title)}`;
    for (const recipe of recipes) titles.set(titleKey(recipe), (titles.get(titleKey(recipe)) ?? 0) + 1);

    const found = recipes.map((recipe) => {
      const options = recipe.components.flatMap((component) => component.options);
      const lines = [...recipe.ingredients, ...options.filter((option) => option.ingredientId)];
      const unknownNutrition = lines.some((item: any) => {
        const variant = item.variant ?? item.ingredient?.variants.find((v: any) => v.isDefault);
        return !variant || Object.keys(macros).some((field) => variant[field] === null);
      });
      const issues = [
        !recipe.imageUrl?.trim() && "NO_IMAGE",
        !recipe.instructions?.trim() && "NO_INSTRUCTIONS",
        lines.length === 0 && !options.some((option) => option.recipeId) && "NO_CONTENT",
        recipe.customCalories === null && unknownNutrition && "UNKNOWN_NUTRITION",
        titles.get(titleKey(recipe))! > 1 && "POSSIBLE_DUPLICATE",
      ].filter((issue): issue is string => !!issue && !dismissed.has(`${recipe.id}:${issue}`));
      return { id: recipe.id, title: recipe.title, userId: recipe.userId, issues };
    });

    const matching = found.filter((item) =>
      filter.issue ? item.issues.includes(filter.issue) : item.issues.length > 0,
    );
    const { take, skip } = paging(filter.page, filter.pageSize);
    return { total: matching.length, items: matching.slice(skip, skip + take) };
  }

  async dismiss(entityType: string, entityId: number, rule: string) {
    const where = { entityType_entityId_rule: { entityType, entityId, rule } };
    await prisma.auditDismissal.upsert({ where, update: {}, create: { entityType, entityId, rule } });
    return { dismissed: true };
  }
}

export const auditService = new AuditService();
