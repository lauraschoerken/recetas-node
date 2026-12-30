import { Prisma, PrismaClient } from "@prisma/client";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import {
  CreateRecipeDto,
  UpdateRecipeDto,
  RecipeWithComponents,
} from "../domain";
import { mediaService } from "./media.service";

const prisma = new PrismaClient();

type RecipeImportContext = {
  createdRecipeIds: Set<number>;
  createdIngredientIds: Set<number>;
};

const recipeInclude = {
  ingredients: {
    include: {
      ingredient: {
        include: {
          conversions: true,
          variants: true,
          tagAssignments: {
            include: { tag: true },
          },
        },
      },
      variant: true,
      cookedVariant: true,
    },
  },
  components: {
    orderBy: { sortOrder: "asc" as const },
    include: {
      options: {
        include: {
          recipe: {
            include: {
              ingredients: {
                include: {
                  ingredient: {
                    include: {
                      conversions: true,
                      variants: true,
                    },
                  },
                  variant: true,
                  cookedVariant: true,
                },
              },
              components: {
                orderBy: { sortOrder: "asc" as const },
                include: {
                  options: {
                    include: {
                      ingredient: {
                        include: {
                          conversions: true,
                          variants: true,
                        },
                      },
                      variant: true,
                      cookedVariant: true,
                    },
                  },
                },
              },
            },
          },
          ingredient: {
            include: {
              conversions: true,
              variants: true,
            },
          },
          variant: true,
          cookedVariant: true,
          pinnedRevision: { select: { id: true, version: true, snapshot: true } },
        },
      },
    },
  },
  user: {
    select: { name: true },
  },
  sourceRecipe: {
    select: { id: true, title: true, status: true, isPublic: true },
  },
};

export class RecipeService {
  private readonly validatedImportImageUrls = new Map<string, number>();

  private async createRevision(recipeId: number) {
    const recipe = await prisma.recipe.findUnique({
      where: { id: recipeId },
      include: recipeInclude,
    });
    if (!recipe) return null;

    const latest = await prisma.recipeRevision.findFirst({
      where: { recipeId },
      orderBy: { version: "desc" },
      select: { version: true },
    });
    const snapshot = JSON.parse(
      JSON.stringify(this.mapRecipe(recipe, recipe.user.name)),
    ) as Prisma.InputJsonValue;
    return prisma.recipeRevision.create({
      data: {
        recipeId,
        version: (latest?.version ?? 0) + 1,
        snapshot,
      },
    });
  }

  private async ensureLatestRevision(recipeId: number) {
    return (
      (await prisma.recipeRevision.findFirst({
        where: { recipeId },
        orderBy: { version: "desc" },
      })) ?? (await this.createRevision(recipeId))
    );
  }

  private async wouldCreateCycle(parentRecipeId: number, childRecipeId: number) {
    if (parentRecipeId === childRecipeId) return true;
    const visited = new Set<number>();
    const pending = [childRecipeId];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current === parentRecipeId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      const children = await prisma.recipeComponentOption.findMany({
        where: { component: { recipeId: current }, recipeId: { not: null } },
        select: { recipeId: true },
      });
      for (const child of children) {
        if (child.recipeId != null) pending.push(child.recipeId);
      }
    }
    return false;
  }

  private async validateAndPinReferencedRecipe(
    parentRecipeId: number,
    childRecipeId: number,
    userId: number,
  ) {
    const child = await prisma.recipe.findFirst({
      where: {
        id: childRecipeId,
        status: "ACTIVE",
        OR: [{ userId }, { isPublic: true }],
      },
      select: { id: true },
    });
    if (!child) {
      throw { httpCode: 400, message: "La subreceta no está disponible" };
    }
    if (await this.wouldCreateCycle(parentRecipeId, childRecipeId)) {
      throw { httpCode: 400, message: "Una receta no puede incluirse a sí misma directa o indirectamente" };
    }
    return this.ensureLatestRevision(childRecipeId);
  }

  private async publishRecipeIngredients(recipeId: number): Promise<void> {
    await prisma.ingredient.updateMany({
      where: {
        status: { not: "GLOBAL" },
        OR: [
          { recipes: { some: { recipeId } } },
          {
            componentOptions: {
              some: { component: { recipeId } },
            },
          },
        ],
      },
      data: { status: "GLOBAL", createdByUserId: null },
    });
  }

  /**
   * Publishing a composed recipe also publishes every recipe owned by the same
   * user that can be selected from one of its components. The visited set
   * protects legacy data containing circular references.
   */
  private async publishOwnedRecipeTree(
    recipeId: number,
    ownerUserId: number,
    visited = new Set<number>(),
  ): Promise<void> {
    if (visited.has(recipeId)) return;
    visited.add(recipeId);

    const recipe = await prisma.recipe.findFirst({
      where: { id: recipeId, userId: ownerUserId },
      select: {
        id: true,
        isPublic: true,
        components: {
          select: {
            options: {
              where: { recipeId: { not: null } },
              select: { recipeId: true },
            },
          },
        },
      },
    });
    if (!recipe) return;

    if (!recipe.isPublic) {
      await prisma.recipe.update({
        where: { id: recipe.id },
        data: { isPublic: true },
      });
    }
    await this.publishRecipeIngredients(recipe.id);

    const childIds = new Set<number>();
    for (const component of recipe.components) {
      for (const option of component.options) {
        if (option.recipeId != null) childIds.add(option.recipeId);
      }
    }
    for (const childId of childIds) {
      await this.publishOwnedRecipeTree(childId, ownerUserId, visited);
    }
  }

  async getAll(
    userId: number,
    opts: {
      page?: number;
      pageSize?: number;
      search?: string;
      visibility?: string;
      ingredient?: string;
      ingredientIds?: number[];
      difficulty?: string;
      minCookTime?: number;
      maxCookTime?: number;
      tagIds?: number[];
      excludeTagIds?: number[];
      sortBy?: string;
      sortOrder?: string;
      authorId?: number;
      hidden?: string;
      favorite?: boolean;
      userRole?: string;
    } = {},
  ): Promise<{
    data: RecipeWithComponents[];
    total: number;
    hiddenTotal: number;
  }> {
    const {
      page,
      pageSize,
      search = "",
      visibility = "all",
      ingredient = "",
      ingredientIds: selectedIngredientIds = [],
      difficulty = "",
      minCookTime,
      maxCookTime,
      tagIds = [],
      excludeTagIds = [],
      sortBy = "createdAt",
      sortOrder = "desc",
      authorId,
      hidden = "exclude",
      favorite = false,
      userRole,
    } = opts;

    // Filtro de visibilidad
    let visibilityFilter: object;
    const isAdmin = userRole === "ADMIN";
    if (visibility === "public") {
      visibilityFilter = { isPublic: true };
    } else if (visibility === "mine") {
      visibilityFilter = { userId };
    } else if (visibility === "private") {
      visibilityFilter = isAdmin
        ? { isPublic: false }
        : { userId, isPublic: false };
    } else {
      visibilityFilter = isAdmin
        ? {}
        : { OR: [{ userId }, { isPublic: true }] };
    }

    // Ordenación
    const allowedSortFields = [
      "createdAt",
      "updatedAt",
      "title",
      "cookTimeMinutes",
      "difficulty",
    ];
    const safeSortBy = allowedSortFields.includes(sortBy)
      ? sortBy
      : "createdAt";
    const safeSortOrder = sortOrder === "asc" ? "asc" : "desc";

    // Búsqueda por título insensible a tildes
    let searchIds: number[] | null = null;
    if (search) {
      const pattern = `%${search}%`;
      const rows = await prisma.$queryRaw<{ id: number }[]>(
        Prisma.sql`SELECT id FROM "Recipe" WHERE unaccent(lower(title)) LIKE unaccent(lower(${pattern}))`,
      );
      searchIds = rows.map((r) => r.id);
    }

    const buildIngredientPresenceFilter = (ids: number[]) => ({
      OR: [
        {
          ingredients: {
            some: { ingredientId: { in: ids } },
          },
        },
        {
          components: {
            some: {
              options: {
                some: {
                  OR: [
                    { ingredientId: { in: ids } },
                    {
                      recipe: {
                        ingredients: {
                          some: { ingredientId: { in: ids } },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      ],
    });

    // El texto libre conserva compatibilidad con clientes antiguos. Los IDs
    // seleccionados se aplican individualmente para exigir que estén todos.
    const ingredientFilters: object[] = Array.from(
      new Set(selectedIngredientIds),
    ).map((id) => buildIngredientPresenceFilter([id]));
    if (ingredient) {
      const pattern = `%${ingredient}%`;
      const rows = await prisma.$queryRaw<{ id: number }[]>(
        Prisma.sql`SELECT id FROM "Ingredient" WHERE unaccent(lower(name)) LIKE unaccent(lower(${pattern}))`,
      );
      const matchingIds = rows.map((r) => r.id);
      ingredientFilters.push(
        matchingIds.length > 0
          ? buildIngredientPresenceFilter(matchingIds)
          : { id: -1 },
      );
    }

    const buildHiddenFilter = (scope: string) =>
      scope === "only"
        ? {
            hiddenByUsers: { some: { userId } },
            isPublic: true,
            userId: { not: userId },
          }
        : { NOT: { hiddenByUsers: { some: { userId } } } };

    // A personal version replaces its public source in the library. The source
    // is still reachable from the lineage link inside the personal recipe.
    const ownedForks = isAdmin
      ? []
      : await prisma.recipe.findMany({
          where: {
            userId,
            status: "ACTIVE",
            sourceRecipeId: { not: null },
          },
          select: { sourceRecipeId: true },
        });
    const replacedSourceIds = Array.from(
      new Set(
        ownedForks
          .map((recipe) => recipe.sourceRecipeId)
          .filter((recipeId): recipeId is number => recipeId != null),
      ),
    );

    const buildWhere = (hiddenScope: string) => ({
      AND: [
        { status: "ACTIVE" },
        visibilityFilter,
        buildHiddenFilter(hiddenScope),
        ...(replacedSourceIds.length > 0
          ? [{ id: { notIn: replacedSourceIds } }]
          : []),
        ...(searchIds !== null ? [{ id: { in: searchIds } }] : []),
        ...ingredientFilters,
        ...(difficulty
          ? [
              {
                difficulty: {
                  equals: difficulty,
                  mode: "insensitive" as const,
                },
              },
            ]
          : []),
        ...(minCookTime != null
          ? [{ cookTimeMinutes: { gte: minCookTime } }]
          : []),
        ...(maxCookTime != null
          ? [{ cookTimeMinutes: { lte: maxCookTime } }]
          : []),
        ...(tagIds.length > 0
          ? [
              {
                ingredients: {
                  some: {
                    ingredient: {
                      tagAssignments: {
                        some: {
                          tagId: { in: tagIds },
                        },
                      },
                    },
                  },
                },
              },
            ]
          : []),
        ...(excludeTagIds.length > 0
          ? [
              {
                NOT: {
                  ingredients: {
                    some: {
                      ingredient: {
                        tagAssignments: {
                          some: {
                            tagId: { in: excludeTagIds },
                          },
                        },
                      },
                    },
                  },
                },
              },
            ]
          : []),
        ...(authorId != null ? [{ userId: authorId }] : []),
        ...(favorite ? [{ favorites: { some: { userId } } }] : []),
      ],
    });
    const where = buildWhere(hidden);
    const hiddenWhere = buildWhere("only");
    const [recipes, total, hiddenTotal] = await prisma.$transaction([
      prisma.recipe.findMany({
        where,
        include: {
          ...recipeInclude,
          favorites: { where: { userId }, select: { id: true } },
        },
        orderBy: { [safeSortBy]: safeSortOrder },
        ...(page && pageSize
          ? { skip: (page - 1) * pageSize, take: pageSize }
          : {}),
      }),
      prisma.recipe.count({ where }),
      prisma.recipe.count({ where: hiddenWhere }),
    ]);

    const mapped = recipes.map((r) => {
      const mappedRecipe = this.mapRecipe(r, r.user.name);
      mappedRecipe.isFavorite = r.favorites.length > 0;
      return mappedRecipe;
    });

    // Aplicar preferencias de usuario sobre tags (color override y ocultas)
    const allTagIds = Array.from(
      new Set(mapped.flatMap((r) => (r.tags || []).map((t: any) => t.id))),
    );
    if (allTagIds.length > 0) {
      const userPrefs = await prisma.ingredientTagUserPreference.findMany({
        where: { userId, tagId: { in: allTagIds } },
      });
      const prefMap = new Map(userPrefs.map((p) => [p.tagId, p]));
      for (const r of mapped) {
        if (r.tags) {
          r.tags = r.tags
            .filter((t: any) => !prefMap.get(t.id)?.isHiddenGlobally)
            .map((t: any) => {
              const pref = prefMap.get(t.id);
              return pref?.colorOverride
                ? { ...t, color: pref.colorOverride }
                : t;
            });
        }
      }
    }

    return {
      data: await this.applyUserConversionOverridesToRecipes(mapped, userId),
      total,
      hiddenTotal,
    };
  }

  async getAuthors(
    userId: number,
    userRole?: string,
    hidden = "exclude",
  ): Promise<{ id: number; name: string }[]> {
    const recipeFilters =
      hidden === "only"
        ? [
            { isPublic: true },
            { userId: { not: userId } },
            { hiddenByUsers: { some: { userId } } },
            { status: "ACTIVE" },
          ]
        : [
            userRole === "ADMIN"
              ? {}
              : { OR: [{ userId }, { isPublic: true }] },
            { NOT: { hiddenByUsers: { some: { userId } } } },
            { status: "ACTIVE" },
          ];
    const users = await prisma.user.findMany({
      where: {
        recipes: {
          some: {
            AND: recipeFilters,
          },
        },
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    return users;
  }

  async hide(id: number, userId: number): Promise<void> {
    const recipe = await prisma.recipe.findFirst({
      where: { id, status: "ACTIVE", isPublic: true, userId: { not: userId } },
      select: { id: true },
    });

    if (!recipe) {
      throw {
        httpCode: 404,
        message: "Solo puedes ocultar recetas públicas de otros usuarios",
      };
    }

    await prisma.recipeUserHide.upsert({
      where: { userId_recipeId: { userId, recipeId: id } },
      create: { userId, recipeId: id },
      update: {},
    });
  }

  async unhide(id: number, userId: number): Promise<void> {
    await prisma.recipeUserHide.deleteMany({
      where: { userId, recipeId: id },
    });
  }

  async getHidden(
    userId: number,
    opts: { page?: number; pageSize?: number; search?: string; authorId?: number },
  ) {
    return this.getAll(userId, { ...opts, hidden: "only" });
  }

  async favorite(id: number, userId: number): Promise<void> {
    const recipe = await prisma.recipe.findFirst({
      where: {
        id,
        status: "ACTIVE",
        OR: [{ userId }, { isPublic: true }],
      },
      select: { id: true },
    });
    if (!recipe) throw { httpCode: 404, message: "Receta no encontrada" };
    const personalVersion = await prisma.recipe.findFirst({
      where: { userId, sourceRecipeId: id, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "desc" },
    });
    const favoriteRecipeId = personalVersion?.id ?? id;
    if (personalVersion) {
      await prisma.recipeFavorite.deleteMany({ where: { userId, recipeId: id } });
    }
    await prisma.recipeFavorite.upsert({
      where: { userId_recipeId: { userId, recipeId: favoriteRecipeId } },
      create: { userId, recipeId: favoriteRecipeId },
      update: {},
    });
  }

  async unfavorite(id: number, userId: number): Promise<void> {
    await prisma.recipeFavorite.deleteMany({ where: { userId, recipeId: id } });
  }

  async getFavorites(
    userId: number,
    opts: { page?: number; pageSize?: number; search?: string } = {},
  ) {
    return this.getAll(userId, { ...opts, favorite: true });
  }

  async suggestions(
    query: string,
    userId: number,
    excludeRecipeId?: number,
  ) {
    const normalized = query.trim();
    if (normalized.length < 2) return [];
    return prisma.recipe.findMany({
      where: {
        status: "ACTIVE",
        id: excludeRecipeId ? { not: excludeRecipeId } : undefined,
        title: { contains: normalized, mode: "insensitive" },
        OR: [{ userId }, { isPublic: true }],
      },
      select: {
        id: true,
        title: true,
        imageUrl: true,
        servings: true,
        userId: true,
        isPublic: true,
        user: { select: { name: true } },
      },
      orderBy: [{ userId: "asc" }, { updatedAt: "desc" }],
      take: 8,
    });
  }

  async fork(id: number, userId: number): Promise<RecipeWithComponents> {
    const existingPersonalVersion = await prisma.recipe.findFirst({
      where: { userId, sourceRecipeId: id, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "desc" },
    });
    if (existingPersonalVersion) {
      return (await this.getById(existingPersonalVersion.id, userId))!;
    }

    const source = await this.getById(id, userId);
    if (!source) throw { httpCode: 404, message: "Receta no encontrada" };

    const sourceRevision = await this.ensureLatestRevision(id);
    const created = await this.create(
      {
        title: `${source.title} (mi versión)`,
        description: source.description ?? undefined,
        instructions: source.instructions ?? undefined,
        imageUrl: source.imageUrl ?? undefined,
        cookTimeMinutes: source.cookTimeMinutes ?? undefined,
        difficulty: source.difficulty ?? undefined,
        servings: source.servings,
        isPublic: false,
        defaultLocation: source.defaultLocation,
        customCalories: source.customCalories,
        customProtein: source.customProtein,
        customCarbs: source.customCarbs,
        customFat: source.customFat,
        customFiber: source.customFiber,
        ingredients: source.ingredients.map((ingredient: any, index: number) => ({
          ingredientId: ingredient.id,
          name: ingredient.name,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          variantId: ingredient.variantId,
          cookedVariantId: ingredient.cookedVariantId,
          purpose: ingredient.purpose,
          sortOrder: index,
        })),
        components: source.components.map((component) => ({
          name: component.name,
          sortOrder: component.sortOrder,
          isOptional: component.isOptional,
          defaultEnabled: component.defaultEnabled,
          options: component.options.map((option: any) => ({
            name: option.name,
            isDefault: option.isDefault,
            recipeId: undefined,
            recipeSnapshot: option.recipe ?? undefined,
            pinnedRevisionId: option.pinnedRevisionId ?? undefined,
            ingredientId: option.ingredient?.id,
            quantity: option.quantity ?? undefined,
            unit: option.unit ?? undefined,
            recipeServings: option.recipeServings ?? undefined,
          })),
        })),
      } as CreateRecipeDto,
      userId,
    );

    await prisma.recipe.update({
      where: { id: created.id },
      data: {
        sourceRecipeId: id,
        sourceRevisionId: sourceRevision?.id ?? null,
        sourceTitleSnapshot: source.title,
        sourceAuthorSnapshot: source.authorName ?? null,
      },
    });

    // If the source was a favourite, the personal version takes its place.
    // This prevents both entries from appearing in the favourites view.
    const sourceWasFavorite = await prisma.recipeFavorite.findUnique({
      where: { userId_recipeId: { userId, recipeId: id } },
      select: { id: true },
    });
    if (sourceWasFavorite) {
      await prisma.$transaction([
        prisma.recipeFavorite.delete({
          where: { userId_recipeId: { userId, recipeId: id } },
        }),
        prisma.recipeFavorite.upsert({
          where: { userId_recipeId: { userId, recipeId: created.id } },
          create: { userId, recipeId: created.id },
          update: {},
        }),
      ]);
    }
    return (await this.getById(created.id, userId))!;
  }

  /**
   * Preserve the last visible state for followers before the owner changes or
   * archives a recipe. Existing personal versions are only notified; a new
   * private copy is created solely for users who only had a favourite.
   */
  private async preserveFollowersBeforeChange(
    recipeId: number,
    ownerUserId: number,
    reason: "SOURCE_UPDATED" | "SOURCE_ARCHIVED",
  ): Promise<void> {
    const [favorites, existingForks] = await Promise.all([
      prisma.recipeFavorite.findMany({
        where: { recipeId, userId: { not: ownerUserId } },
        select: { userId: true },
      }),
      prisma.recipe.findMany({
        where: {
          sourceRecipeId: recipeId,
          userId: { not: ownerUserId },
          status: "ACTIVE",
        },
        select: { id: true, userId: true },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const forkByUser = new Map<number, number>();
    for (const fork of existingForks) {
      if (!forkByUser.has(fork.userId)) forkByUser.set(fork.userId, fork.id);
    }

    if (existingForks.length > 0) {
      await prisma.recipe.updateMany({
        where: { id: { in: existingForks.map((fork) => fork.id) } },
        data: {
          sourceUpdateAvailable: true,
          sourceChangeReason: reason,
          sourceChangedAt: new Date(),
        },
      });
    }

    for (const favorite of favorites) {
      const existingForkId = forkByUser.get(favorite.userId);
      if (existingForkId) {
        await prisma.$transaction([
          prisma.recipeFavorite.deleteMany({
            where: { userId: favorite.userId, recipeId },
          }),
          prisma.recipeFavorite.upsert({
            where: {
              userId_recipeId: {
                userId: favorite.userId,
                recipeId: existingForkId,
              },
            },
            create: { userId: favorite.userId, recipeId: existingForkId },
            update: {},
          }),
        ]);
        continue;
      }

      const preserved = await this.fork(recipeId, favorite.userId);
      await prisma.recipe.update({
        where: { id: preserved.id },
        data: {
          title: `${preserved.sourceTitleSnapshot ?? preserved.title} (versión guardada)`,
          sourceUpdateAvailable: true,
          sourceChangeReason: reason,
          sourceChangedAt: new Date(),
        },
      });
    }
  }

  async followSource(id: number, userId: number): Promise<{ sourceRecipeId: number }> {
    const personal = await prisma.recipe.findFirst({
      where: { id, userId, status: "ACTIVE", sourceRecipeId: { not: null } },
      select: {
        id: true,
        sourceRecipeId: true,
        sourceRecipe: { select: { id: true, status: true, isPublic: true } },
      },
    });
    if (
      !personal?.sourceRecipeId ||
      personal.sourceRecipe?.status !== "ACTIVE" ||
      !personal.sourceRecipe.isPublic
    ) {
      throw { httpCode: 409, message: "La receta original ya no está disponible" };
    }

    const personalVersions = await prisma.recipe.findMany({
      where: {
        userId,
        sourceRecipeId: personal.sourceRecipeId,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const personalVersionIds = personalVersions.map((recipe) => recipe.id);

    await prisma.$transaction([
      prisma.recipe.updateMany({
        where: { id: { in: personalVersionIds } },
        data: { status: "ARCHIVED", archivedAt: new Date(), isPublic: false },
      }),
      prisma.recipeFavorite.deleteMany({
        where: { userId, recipeId: { in: personalVersionIds } },
      }),
      prisma.recipeFavorite.upsert({
        where: {
          userId_recipeId: { userId, recipeId: personal.sourceRecipeId },
        },
        create: { userId, recipeId: personal.sourceRecipeId },
        update: {},
      }),
    ]);
    return { sourceRecipeId: personal.sourceRecipeId };
  }

  async getById(
    id: number,
    userId: number,
    userRole?: string,
  ): Promise<RecipeWithComponents | null> {
    const recipe = await prisma.recipe.findFirst({
      where: {
        id,
        status: "ACTIVE",
        ...(userRole === "ADMIN"
          ? {}
          : { OR: [{ userId }, { isPublic: true }] }),
      },
      include: {
        ...recipeInclude,
        favorites: { where: { userId }, select: { id: true } },
        hiddenByUsers: {
          where: { userId },
          select: { id: true },
        },
      },
    });

    if (!recipe) return null;

    const mapped = this.mapRecipe(recipe, recipe.user.name);
    mapped.isHiddenForCurrentUser = recipe.hiddenByUsers.length > 0;
    mapped.isFavorite = recipe.favorites.length > 0;

    // Aplicar preferencias de usuario sobre tags: color override y filtrar ocultas
    if (mapped.tags && mapped.tags.length > 0) {
      const tagIds = mapped.tags.map((t: any) => t.id);
      const userPrefs = await prisma.ingredientTagUserPreference.findMany({
        where: { userId, tagId: { in: tagIds } },
      });
      const prefMap = new Map(userPrefs.map((p) => [p.tagId, p]));
      mapped.tags = mapped.tags
        .filter((t: any) => !prefMap.get(t.id)?.isHiddenGlobally)
        .map((t: any) => {
          const pref = prefMap.get(t.id);
          return pref?.colorOverride ? { ...t, color: pref.colorOverride } : t;
        });
    }

    return (
      await this.applyUserConversionOverridesToRecipes([mapped], userId)
    )[0];
  }

  async create(
    data: CreateRecipeDto,
    userId: number,
  ): Promise<RecipeWithComponents> {
    // Verificar que el usuario existe
    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      throw new Error(`User with id ${userId} does not exist`);
    }

    const referencedRecipeIds = Array.from(
      new Set(
        (data.components || [])
          .flatMap((component) => component.options || [])
          .map((option) => option.recipeId)
          .filter((id): id is number => typeof id === "number"),
      ),
    );
    if (referencedRecipeIds.length > 0) {
      const visibleCount = await prisma.recipe.count({
        where: {
          id: { in: referencedRecipeIds },
          status: "ACTIVE",
          OR: [{ userId }, { isPublic: true }],
        },
      });
      if (visibleCount !== referencedRecipeIds.length) {
        throw { httpCode: 400, message: "Alguna subreceta no está disponible" };
      }
    }

    // Paso 1: Preparar ingredientes si existen
    const ingredientData: {
      quantity: number;
      unit: string;
      ingredientId: number;
      variantId: number | null;
      cookedVariantId: number | null;
      sortOrder: number;
      purpose: string | null;
    }[] = [];
    const validIngredients = (data.ingredients || []).filter(
      (ing) => ing.name && ing.name.trim() !== "",
    );

    const localizedRecipeImage = await mediaService.localizeOrKeep(data.imageUrl, "recipes");

    for (let ingredientIndex = 0; ingredientIndex < validIngredients.length; ingredientIndex++) {
      const ing = validIngredients[ingredientIndex];
      const ingredient = ing.ingredientId
        ? await prisma.ingredient.findUnique({
            where: { id: ing.ingredientId },
            include: { variants: true, conversions: true },
          })
        : await this.getOrCreateIngredient(
            ing.name,
            ing.unit,
            (ing as any).imageUrl,
          );

      if ((ing as any).imageUrl && ingredient) {
        const localizedIngredientImage = await mediaService.localizeOrKeep(
          String((ing as any).imageUrl).trim(),
          "ingredients",
        );
        const hasImage = ingredient.imageUrl?.trim();
        if (!hasImage || hasImage !== localizedIngredientImage) {
          await prisma.ingredient.update({
            where: { id: ingredient.id },
            data: { imageUrl: localizedIngredientImage },
          });
        }
      }

      if (!ingredient) {
        throw new Error(
          `No se encontró el ingrediente con id ${ing.ingredientId}`,
        );
      }

      let variantId = (ing as any).variantId || null;
      let cookedVariantId = (ing as any).cookedVariantId || null;

      // Si no se especifica variante, usar la por defecto
      if (!variantId) {
        const variants = await prisma.ingredientVariant.findMany({
          where: { ingredientId: ingredient.id },
        });
        const defaultVariant = variants.find((v) => v.isDefault) || variants[0];
        variantId = defaultVariant?.id || null;
      }

      ingredientData.push({
        quantity: ing.quantity,
        unit: ing.unit,
        ingredientId: ingredient.id,
        variantId,
        cookedVariantId,
        sortOrder: (ing as any).sortOrder ?? ingredientIndex,
        purpose: (ing as any).purpose || null,
      });
    }

    // Paso 2: Crear la receta base (sin relaciones anidadas)
    const recipeData: any = {
      title: data.title,
      description: data.description || null,
      instructions: data.instructions || null,
      imageUrl: localizedRecipeImage || null,
      cookTimeMinutes: data.cookTimeMinutes || null,
      difficulty: data.difficulty || null,
      servings: data.servings || 4,
      isPublic: data.isPublic || false,
      userId,
      // Macros manuales
      customCalories: (data as any).customCalories || null,
      customProtein: (data as any).customProtein || null,
      customCarbs: (data as any).customCarbs || null,
      customFat: (data as any).customFat || null,
      customFiber: (data as any).customFiber || null,
      defaultLocation: data.defaultLocation || null,
    };

    const recipe = await prisma.recipe.create({
      data: recipeData,
    });

    // Paso 2.5: Crear ingredientes por separado
    for (const ing of ingredientData) {
      await prisma.recipeIngredient.create({
        data: {
          recipeId: recipe.id,
          ingredientId: ing.ingredientId,
          quantity: ing.quantity,
          unit: ing.unit,
          variantId: ing.variantId,
          cookedVariantId: ing.cookedVariantId,
          sortOrder: ing.sortOrder,
          purpose: ing.purpose,
        },
      });
    }

    // Paso 3: Crear componentes si existen
    if (data.components && data.components.length > 0) {
      for (let i = 0; i < data.components.length; i++) {
        const comp = data.components[i];

        // Crear el componente
        const component = await prisma.recipeComponent.create({
          data: {
            name: comp.name,
            sortOrder: comp.sortOrder ?? i,
            isOptional: comp.isOptional || false,
            defaultEnabled: comp.defaultEnabled !== false,
            recipeId: recipe.id,
          },
        });

        // Crear las opciones del componente
        if (comp.options && comp.options.length > 0) {
          for (const opt of comp.options) {
            let ingredientId: number | null = null;
            let variantId: number | null = null;
            let cookedVariantId: number | null =
              (opt as any).cookedVariantId || null;
            const pinnedRevision = opt.recipeId
              ? await this.validateAndPinReferencedRecipe(recipe.id, opt.recipeId, userId)
              : null;

            if (opt.ingredientId) {
              const ingredient = await prisma.ingredient.findUnique({
                where: { id: opt.ingredientId },
                include: { variants: true },
              });
              if (!ingredient) {
                throw new Error(
                  `No se encontró el ingrediente con id ${opt.ingredientId}`,
                );
              }
              ingredientId = ingredient.id;

              const variants = await prisma.ingredientVariant.findMany({
                where: { ingredientId: ingredient.id },
              });
              const defaultVariant =
                variants.find((v) => v.isDefault) || variants[0];
              variantId = defaultVariant?.id || null;
            } else if (opt.ingredientName) {
              const ingredient = await this.getOrCreateIngredient(
                opt.ingredientName,
                opt.unit || "g",
              );
              ingredientId = ingredient.id;

              const variants = await prisma.ingredientVariant.findMany({
                where: { ingredientId: ingredient.id },
              });
              const defaultVariant =
                variants.find((v) => v.isDefault) || variants[0];
              variantId = defaultVariant?.id || null;
            }

            await prisma.recipeComponentOption.create({
              data: {
                name: opt.name,
                isDefault: opt.isDefault || false,
                componentId: component.id,
                recipeId:
                  opt.recipeId && opt.recipeId !== recipe.id
                    ? opt.recipeId
                    : null,
                ingredientId,
                variantId,
                cookedVariantId,
                quantity: opt.quantity || null,
                unit: opt.unit || null,
                recipeServings: opt.recipeServings || null,
                pinnedRevisionId: pinnedRevision?.id ?? opt.pinnedRevisionId ?? null,
                recipeSnapshot:
                  pinnedRevision?.snapshot ??
                  ((opt as any).recipeSnapshot as Prisma.InputJsonValue | undefined),
              },
            });
          }
        }
      }
    }

    if (recipe.isPublic) {
      await this.publishOwnedRecipeTree(recipe.id, recipe.userId);
    }

    // Paso 4: Recargar y devolver la receta completa
    const fullRecipe = await prisma.recipe.findUnique({
      where: { id: recipe.id },
      include: recipeInclude,
    });

    const mappedCreate = this.mapRecipe(fullRecipe!, fullRecipe!.user.name);
    await this.createRevision(recipe.id);
    return (
      await this.applyUserConversionOverridesToRecipes([mappedCreate], userId)
    )[0];
  }

  async update(
    id: number,
    data: UpdateRecipeDto,
    userId: number,
    userRole?: string,
  ): Promise<RecipeWithComponents | null> {
    const existing = await prisma.recipe.findFirst({
      where: { id, ...(userRole === "ADMIN" ? {} : { userId }) },
    });

    if (!existing) return null;

    const localizedRecipeImage = data.imageUrl === undefined
      ? undefined
      : await mediaService.localizeOrKeep(data.imageUrl, "recipes");

    // Validar antes de borrar las relaciones actuales. Así un ID inválido o
    // un ciclo no deja la receta a medias.
    for (const ingredient of data.ingredients || []) {
      if (
        ingredient.ingredientId &&
        !(await prisma.ingredient.findUnique({ where: { id: ingredient.ingredientId }, select: { id: true } }))
      ) {
        throw { httpCode: 400, message: "Algún ingrediente no está disponible" };
      }
    }
    for (const component of data.components || []) {
      for (const option of component.options || []) {
        if (option.recipeId) {
          await this.validateAndPinReferencedRecipe(id, option.recipeId, userId);
        }
        if (
          option.ingredientId &&
          !(await prisma.ingredient.findUnique({ where: { id: option.ingredientId }, select: { id: true } }))
        ) {
          throw { httpCode: 400, message: "Algún ingrediente no está disponible" };
        }
      }
    }

    await this.preserveFollowersBeforeChange(id, existing.userId, "SOURCE_UPDATED");

    // Eliminar ingredientes existentes si se envían nuevos
    if (data.ingredients) {
      await prisma.recipeIngredient.deleteMany({
        where: { recipeId: id },
      });
    }

    // Eliminar componentes existentes si se envían nuevos
    if (data.components) {
      await prisma.recipeComponent.deleteMany({
        where: { recipeId: id },
      });
    }

    // Preparar ingredientes si existen
    const ingredientData: {
      quantity: number;
      unit: string;
      ingredientId: number;
      variantId: number | null;
      cookedVariantId: number | null;
      sortOrder: number;
      purpose: string | null;
    }[] = [];
    if (data.ingredients && data.ingredients.length > 0) {
      for (let ingredientIndex = 0; ingredientIndex < data.ingredients.length; ingredientIndex++) {
        const ing = data.ingredients[ingredientIndex];
        const ingredient = ing.ingredientId
          ? await prisma.ingredient.findUnique({
              where: { id: ing.ingredientId },
              include: { variants: true, conversions: true },
            })
          : await this.getOrCreateIngredient(ing.name, ing.unit);

        if (!ingredient) {
          throw new Error(
            `No se encontró el ingrediente con id ${ing.ingredientId}`,
          );
        }

        let variantId = (ing as any).variantId || null;
        let cookedVariantId = (ing as any).cookedVariantId || null;

        // Si no se especifica variante de compra, usar la por defecto
        if (!variantId) {
          const variants = await prisma.ingredientVariant.findMany({
            where: { ingredientId: ingredient.id },
          });
          const defaultVariant =
            variants.find((v) => v.isDefault) || variants[0];
          variantId = defaultVariant?.id || null;
        }

        ingredientData.push({
          quantity: ing.quantity,
          unit: ing.unit,
          ingredientId: ingredient.id,
          variantId,
          cookedVariantId,
          sortOrder: (ing as any).sortOrder ?? ingredientIndex,
          purpose: (ing as any).purpose || null,
        });
      }
    }

    // Actualizar receta base
    await prisma.recipe.update({
      where: { id },
      data: {
        title: data.title,
        description: data.description,
        instructions: data.instructions,
        imageUrl: localizedRecipeImage,
        cookTimeMinutes: data.cookTimeMinutes,
        difficulty: data.difficulty,
        servings: data.servings,
        isPublic: data.isPublic,
        // Macros manuales
        customCalories: (data as any).customCalories,
        customProtein: (data as any).customProtein,
        customCarbs: (data as any).customCarbs,
        customFat: (data as any).customFat,
        customFiber: (data as any).customFiber,
        defaultLocation: data.defaultLocation,
        ...(ingredientData.length > 0 && {
          ingredients: {
            create: ingredientData,
          },
        }),
      },
    });

    // Crear componentes si existen
    if (data.components && data.components.length > 0) {
      for (let i = 0; i < data.components.length; i++) {
        const comp = data.components[i];

        const component = await prisma.recipeComponent.create({
          data: {
            name: comp.name,
            sortOrder: comp.sortOrder ?? i,
            isOptional: comp.isOptional || false,
            defaultEnabled: comp.defaultEnabled !== false,
            recipeId: id,
          },
        });

        if (comp.options && comp.options.length > 0) {
          for (const opt of comp.options) {
            let ingredientId: number | null = null;
            let variantId: number | null = null;
            let cookedVariantId: number | null =
              (opt as any).cookedVariantId || null;
            const pinnedRevision = opt.recipeId
              ? await this.validateAndPinReferencedRecipe(id, opt.recipeId, userId)
              : null;

            if (opt.ingredientId) {
              const ingredient = await prisma.ingredient.findUnique({
                where: { id: opt.ingredientId },
                include: { variants: true },
              });
              if (!ingredient) {
                throw new Error(
                  `No se encontró el ingrediente con id ${opt.ingredientId}`,
                );
              }
              ingredientId = ingredient.id;

              const variants = await prisma.ingredientVariant.findMany({
                where: { ingredientId: ingredient.id },
              });
              const defaultVariant =
                variants.find((v) => v.isDefault) || variants[0];
              variantId = defaultVariant?.id || null;
            } else if (opt.ingredientName) {
              const ingredient = await this.getOrCreateIngredient(
                opt.ingredientName,
                opt.unit || "g",
              );
              ingredientId = ingredient.id;

              const variants = await prisma.ingredientVariant.findMany({
                where: { ingredientId: ingredient.id },
              });
              const defaultVariant =
                variants.find((v) => v.isDefault) || variants[0];
              variantId = defaultVariant?.id || null;
            }

            await prisma.recipeComponentOption.create({
              data: {
                name: opt.name,
                isDefault: opt.isDefault || false,
                componentId: component.id,
                recipeId:
                  opt.recipeId && opt.recipeId !== id ? opt.recipeId : null,
                ingredientId,
                variantId,
                cookedVariantId,
                quantity: opt.quantity || null,
                unit: opt.unit || null,
                recipeServings: opt.recipeServings || null,
                pinnedRevisionId: pinnedRevision?.id ?? opt.pinnedRevisionId ?? null,
                recipeSnapshot:
                  pinnedRevision?.snapshot ??
                  ((opt as any).recipeSnapshot as Prisma.InputJsonValue | undefined),
              },
            });
          }
        }
      }
    }

    const isPublicAfterUpdate = data.isPublic ?? existing.isPublic;
    if (isPublicAfterUpdate) {
      await this.publishOwnedRecipeTree(id, existing.userId);
    }

    // Recargar y devolver
    const fullRecipe = await prisma.recipe.findUnique({
      where: { id },
      include: recipeInclude,
    });

    const mappedUpdate = this.mapRecipe(fullRecipe!, fullRecipe!.user.name);
    await this.createRevision(id);
    return (
      await this.applyUserConversionOverridesToRecipes([mappedUpdate], userId)
    )[0];
  }

  async delete(
    id: number,
    userId: number,
    userRole?: string,
  ): Promise<boolean> {
    const existing = await prisma.recipe.findFirst({
      where: { id, ...(userRole === "ADMIN" ? {} : { userId }) },
    });

    if (!existing) return false;

    await this.ensureLatestRevision(id);
    await this.preserveFollowersBeforeChange(id, existing.userId, "SOURCE_ARCHIVED");
    await prisma.$transaction([
      prisma.recipe.update({
        where: { id },
        data: { status: "ARCHIVED", archivedAt: new Date(), isPublic: false },
      }),
      prisma.recipeFavorite.deleteMany({ where: { recipeId: id } }),
      prisma.recipeUserHide.deleteMany({ where: { recipeId: id } }),
    ]);

    return true;
  }

  private async getOrCreateIngredient(
    name: string,
    unit: string,
    imageUrl?: string | null,
  ) {
    const trimmed = name.trim();
    const normalizedName =
      trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();

    // Buscar primero de forma case-insensitive
    let ingredient = await prisma.ingredient.findFirst({
      where: {
        name: { equals: normalizedName, mode: "insensitive" },
      },
      include: { variants: true },
    });

    if (!ingredient) {
      const baseUnit = unit === "g" || unit === "ml" ? unit : "g";
      ingredient = await prisma.ingredient.create({
        data: {
          name: normalizedName,
          unit: baseUnit,
          imageUrl: imageUrl?.trim() || null,
          variants: {
            create: {
              name: "Crudo",
              isDefault: true,
            },
          },
        },
        include: { variants: true },
      });
    } else if (
      imageUrl &&
      imageUrl.trim() &&
      ingredient.imageUrl !== imageUrl.trim()
    ) {
      ingredient = await prisma.ingredient.update({
        where: { id: ingredient.id },
        data: { imageUrl: imageUrl.trim() },
        include: { variants: true },
      });
    } else if (!ingredient.variants || ingredient.variants.length === 0) {
      // Si existe pero no tiene variantes, crear la variante por defecto
      await prisma.ingredientVariant.create({
        data: {
          name: "Crudo",
          isDefault: true,
          ingredientId: ingredient.id,
        },
      });
    }

    return ingredient;
  }

  private getQuantityInGrams(
    quantity: number,
    usedUnit: string,
    baseUnit: string,
    conversions: any[],
  ): number {
    const u = usedUnit.toLowerCase().trim();
    const base = baseUnit.toLowerCase().trim();

    if (u === base || u === "g" || u === "ml") {
      return quantity;
    }

    if (u === "kg" || u === "l") {
      return quantity * 1000;
    }

    if (conversions && conversions.length > 0) {
      // Coincidencia exacta
      const exact = conversions.find(
        (c: any) => c.unitName.toLowerCase() === u,
      );
      if (exact) return quantity * exact.gramsPerUnit;

      // Normalizar plural→singular: "unidades"→"unidad", "cucharadas"→"cucharada"
      const singular = u.endsWith("es")
        ? u.slice(0, -2)
        : u.endsWith("s")
          ? u.slice(0, -1)
          : null;
      if (singular) {
        const fuzzy = conversions.find(
          (c: any) => c.unitName.toLowerCase() === singular,
        );
        if (fuzzy) return quantity * fuzzy.gramsPerUnit;
      }

      // Normalizar singular→plural
      const plural = u + "s";
      const fuzzy2 = conversions.find(
        (c: any) => c.unitName.toLowerCase() === plural,
      );
      if (fuzzy2) return quantity * fuzzy2.gramsPerUnit;
    }

    return quantity;
  }

  private getVariantMacros(
    ingredient: any,
    variant: any,
  ): {
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    fiber: number;
  } {
    if (variant) {
      return {
        calories: variant.calories || 0,
        protein: variant.protein || 0,
        carbs: variant.carbs || 0,
        fat: variant.fat || 0,
        fiber: variant.fiber || 0,
      };
    }

    if (ingredient.variants && ingredient.variants.length > 0) {
      const defaultVariant =
        ingredient.variants.find((v: any) => v.isDefault) ||
        ingredient.variants[0];
      return {
        calories: defaultVariant.calories || 0,
        protein: defaultVariant.protein || 0,
        carbs: defaultVariant.carbs || 0,
        fat: defaultVariant.fat || 0,
        fiber: defaultVariant.fiber || 0,
      };
    }

    return { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
  }

  private calculateNutrition(
    recipe: any,
    ratio: number = 1,
  ): {
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    fiber: number;
  } {
    // Si hay macros manuales, usarlos
    if (recipe.customCalories != null) {
      return {
        calories: recipe.customCalories * ratio,
        protein: (recipe.customProtein || 0) * ratio,
        carbs: (recipe.customCarbs || 0) * ratio,
        fat: (recipe.customFat || 0) * ratio,
        fiber: (recipe.customFiber || 0) * ratio,
      };
    }

    let calories = 0,
      protein = 0,
      carbs = 0,
      fat = 0,
      fiber = 0;

    for (const ri of recipe.ingredients || []) {
      const ing = ri.ingredient;
      const usedUnit = ri.unit || ing.unit;
      const gramsUsed = this.getQuantityInGrams(
        ri.quantity,
        usedUnit,
        ing.unit,
        ing.conversions || [],
      );

      // Aplicar weightFactor: convertir gramos según el cambio de estado (crudo → cocinado)
      const originalVariant =
        ri.variant ||
        (ing.variants || []).find((v: any) => v.isDefault) ||
        (ing.variants || [])[0];
      const nutritionVariant = ri.cookedVariant || originalVariant;
      const originalFactor: number = originalVariant?.weightFactor ?? 1;
      const cookedFactor: number = nutritionVariant?.weightFactor ?? 1;
      const convertedGrams = (gramsUsed / originalFactor) * cookedFactor;
      const factor = (convertedGrams / 100) * ratio;

      const macros = this.getVariantMacros(ing, nutritionVariant);
      calories += macros.calories * factor;
      protein += macros.protein * factor;
      carbs += macros.carbs * factor;
      fat += macros.fat * factor;
      fiber += macros.fiber * factor;
    }

    for (const comp of recipe.components || []) {
      // Si es opcional y defaultEnabled es false, no sumar
      if (comp.isOptional && comp.defaultEnabled === false) {
        continue;
      }

      const defaultOption =
        comp.options.find((o: any) => o.isDefault) || comp.options[0];

      if (defaultOption) {
        const pinnedSnapshot = defaultOption.pinnedRevision?.snapshot ?? defaultOption.recipeSnapshot;
        const pinnedNutrition = pinnedSnapshot?.nutrition;
        if (pinnedSnapshot && pinnedNutrition) {
          const recipeServings = Number(pinnedSnapshot.servings) || 1;
          const usedServings = defaultOption.recipeServings || 1;
          const recipeRatio = ratio * (usedServings / recipeServings);
          calories += (Number(pinnedNutrition.calories) || 0) * recipeRatio;
          protein += (Number(pinnedNutrition.protein) || 0) * recipeRatio;
          carbs += (Number(pinnedNutrition.carbs) || 0) * recipeRatio;
          fat += (Number(pinnedNutrition.fat) || 0) * recipeRatio;
          fiber += (Number(pinnedNutrition.fiber) || 0) * recipeRatio;
        } else if (defaultOption.recipe) {
          const recipeServings = defaultOption.recipe.servings || 1;
          // Default to 1 serving of sub-recipe per serving of main recipe
          const usedServings = defaultOption.recipeServings || 1;
          const recipeRatio = ratio * (usedServings / recipeServings);
          const subNutrition = this.calculateNutrition(
            defaultOption.recipe,
            recipeRatio,
          );
          calories += subNutrition.calories;
          protein += subNutrition.protein;
          carbs += subNutrition.carbs;
          fat += subNutrition.fat;
          fiber += subNutrition.fiber;
        } else if (defaultOption.ingredient) {
          const ing = defaultOption.ingredient;
          const qty = defaultOption.quantity || 100;
          const usedUnit = defaultOption.unit || ing.unit;
          const gramsUsed = this.getQuantityInGrams(
            qty,
            usedUnit,
            ing.unit,
            ing.conversions || [],
          );

          // Aplicar weightFactor igual que para ingredientes directos
          const originalVariant =
            defaultOption.variant ||
            (ing.variants || []).find((v: any) => v.isDefault) ||
            (ing.variants || [])[0];
          const nutritionVariant =
            defaultOption.cookedVariant || originalVariant;
          const originalFactor: number = originalVariant?.weightFactor ?? 1;
          const cookedFactor: number = nutritionVariant?.weightFactor ?? 1;
          const convertedGrams = (gramsUsed / originalFactor) * cookedFactor;
          const factor = (convertedGrams / 100) * ratio;

          const macros = this.getVariantMacros(ing, nutritionVariant);
          calories += macros.calories * factor;
          protein += macros.protein * factor;
          carbs += macros.carbs * factor;
          fat += macros.fat * factor;
          fiber += macros.fiber * factor;
        }
      }
    }

    return { calories, protein, carbs, fat, fiber };
  }

  // Merges user-specific conversion overrides into already-mapped recipe ingredients
  private async applyUserConversionOverridesToRecipes(
    recipes: RecipeWithComponents[],
    userId: number,
  ): Promise<RecipeWithComponents[]> {
    const ingredientIds = new Set<number>();
    for (const r of recipes) {
      for (const ing of r.ingredients || []) {
        ingredientIds.add(ing.id);
      }
    }
    if (ingredientIds.size === 0) return recipes;

    const overrides = await prisma.ingredientConversionUserOverride.findMany({
      where: { userId, ingredientId: { in: Array.from(ingredientIds) } },
    });
    if (overrides.length === 0) return recipes;

    const overrideMap = new Map<number, typeof overrides>();
    for (const o of overrides) {
      if (!overrideMap.has(o.ingredientId)) overrideMap.set(o.ingredientId, []);
      overrideMap.get(o.ingredientId)!.push(o);
    }

    return recipes.map((r) => ({
      ...r,
      ingredients: (r.ingredients || []).map((ing) => {
        const userConvs = overrideMap.get(ing.id);
        if (!userConvs || userConvs.length === 0) return ing;
        const globalUnitNames = new Set(
          (ing.conversions || []).map((c) => c.unitName.toLowerCase()),
        );
        const extraConversions = userConvs
          .filter((co) => !globalUnitNames.has(co.unitName.toLowerCase()))
          .map((co) => ({
            id: co.id,
            unitName: co.unitName,
            gramsPerUnit: co.gramsPerUnit,
            ingredientId: co.ingredientId,
            isUserOverride: true as const,
          }));
        return {
          ...ing,
          conversions: [...(ing.conversions || []), ...extraConversions],
        };
      }),
    }));
  }

  private mapRecipe(recipe: any, authorName?: string): RecipeWithComponents {
    const nutrition = this.calculateNutrition(recipe);
    const hasNutrition =
      nutrition.calories > 0 ||
      nutrition.protein > 0 ||
      nutrition.carbs > 0 ||
      nutrition.fat > 0;
    const servings = recipe.servings || 1;

    return {
      id: recipe.id,
      title: recipe.title,
      description: recipe.description,
      instructions: recipe.instructions,
      imageUrl: recipe.imageUrl,
      cookTimeMinutes: recipe.cookTimeMinutes,
      difficulty: recipe.difficulty,
      servings: recipe.servings,
      isPublic: recipe.isPublic,
      status: recipe.status,
      userId: recipe.userId,
      createdAt: recipe.createdAt,
      updatedAt: recipe.updatedAt,
      authorName,
      isFavorite: Array.isArray(recipe.favorites) ? recipe.favorites.length > 0 : false,
      sourceRecipeId: recipe.sourceRecipeId ?? null,
      sourceRevisionId: recipe.sourceRevisionId ?? null,
      sourceTitleSnapshot: recipe.sourceTitleSnapshot ?? null,
      sourceAuthorSnapshot: recipe.sourceAuthorSnapshot ?? null,
      sourceAvailable:
        recipe.sourceRecipe != null &&
        recipe.sourceRecipe.status === "ACTIVE" &&
        recipe.sourceRecipe.isPublic === true,
      sourceUpdateAvailable: recipe.sourceUpdateAvailable ?? false,
      sourceChangeReason: recipe.sourceChangeReason ?? null,
      sourceChangedAt: recipe.sourceChangedAt ?? null,
      // Macros manuales
      customCalories: recipe.customCalories,
      customProtein: recipe.customProtein,
      customCarbs: recipe.customCarbs,
      customFat: recipe.customFat,
      customFiber: recipe.customFiber,
      defaultLocation: recipe.defaultLocation || null,
      totalCalories: hasNutrition ? Math.round(nutrition.calories) : null,
      caloriesPerServing: hasNutrition
        ? Math.round(nutrition.calories / servings)
        : null,
      nutrition: hasNutrition
        ? {
            calories: Math.round(nutrition.calories),
            protein: Math.round(nutrition.protein * 10) / 10,
            carbs: Math.round(nutrition.carbs * 10) / 10,
            fat: Math.round(nutrition.fat * 10) / 10,
            fiber: Math.round(nutrition.fiber * 10) / 10,
          }
        : null,
      nutritionPerServing: hasNutrition
        ? {
            calories: Math.round(nutrition.calories / servings),
            protein: Math.round((nutrition.protein / servings) * 10) / 10,
            carbs: Math.round((nutrition.carbs / servings) * 10) / 10,
            fat: Math.round((nutrition.fat / servings) * 10) / 10,
            fiber: Math.round((nutrition.fiber / servings) * 10) / 10,
          }
        : null,
      tags: (() => {
        const tagMap = new Map<
          number,
          { id: number; name: string; color: string | null }
        >();
        for (const ri of recipe.ingredients || []) {
          for (const ta of ri.ingredient.tagAssignments || []) {
            if (!tagMap.has(ta.tag.id)) {
              tagMap.set(ta.tag.id, {
                id: ta.tag.id,
                name: ta.tag.name,
                color: ta.tag.color ?? null,
              });
            }
          }
        }
        return Array.from(tagMap.values());
      })(),
      ingredients: (recipe.ingredients || []).map((ri: any) => ({
        id: ri.ingredient.id,
        recipeIngredientId: ri.id,
        name: ri.ingredient.name,
        imageUrl: ri.ingredient.imageUrl || null,
        quantity: ri.quantity,
        unit: ri.unit || ri.ingredient.unit,
        sortOrder: ri.sortOrder ?? 0,
        purpose: ri.purpose ?? null,
        ingredientBaseUnit: ri.ingredient.unit,
        variantId: ri.variantId,
        variantName: ri.variant?.name,
        cookedVariantId: ri.cookedVariantId,
        cookedVariantName: ri.cookedVariant?.name,
        variants: (ri.ingredient.variants || []).map((v: any) => ({
          id: v.id,
          name: v.name,
          isDefault: v.isDefault,
          calories: v.calories,
          protein: v.protein,
          carbs: v.carbs,
          fat: v.fat,
          fiber: v.fiber,
          weightFactor: v.weightFactor || 1,
        })),
        conversions: (ri.ingredient.conversions || []).map((c: any) => ({
          id: c.id,
          unitName: c.unitName,
          gramsPerUnit: c.gramsPerUnit,
        })),
      })),
      components: (recipe.components || []).map((comp: any) => ({
        id: comp.id,
        name: comp.name,
        sortOrder: comp.sortOrder,
        isOptional: comp.isOptional,
        defaultEnabled: comp.defaultEnabled,
        options: comp.options.map((opt: any) => ({
          id: opt.id,
          name:
            opt.name ||
            (opt.recipe ? opt.recipe.title : null) ||
            (opt.ingredient ? opt.ingredient.name : null) ||
            "",
          isDefault: opt.isDefault,
          recipeId: opt.recipeId || null,
          quantity: opt.quantity,
          unit: opt.unit,
          recipeServings: opt.recipeServings,
          pinnedRevisionId: opt.pinnedRevisionId ?? null,
          recipeSnapshot:
            (opt.pinnedRevision?.snapshot as any) ?? (opt.recipeSnapshot as any) ?? null,
          recipe:
            (opt.pinnedRevision?.snapshot as any) ??
            (opt.recipeSnapshot as any) ??
            (opt.recipe ? this.mapRecipe(opt.recipe) : null),
          ingredient: opt.ingredient
            ? {
                id: opt.ingredient.id,
                name: opt.ingredient.name,
                unit: opt.ingredient.unit,
                variantId: opt.variantId,
                variantName: opt.variant?.name,
                cookedVariantId: opt.cookedVariantId,
                cookedVariantName: opt.cookedVariant?.name,
                variants: (opt.ingredient.variants || []).map((v: any) => ({
                  id: v.id,
                  name: v.name,
                  isDefault: v.isDefault,
                  calories: v.calories,
                  protein: v.protein,
                  carbs: v.carbs,
                  fat: v.fat,
                  fiber: v.fiber,
                  weightFactor: v.weightFactor || 1,
                })),
                conversions: (opt.ingredient.conversions || []).map(
                  (c: any) => ({
                    id: c.id,
                    unitName: c.unitName,
                    gramsPerUnit: c.gramsPerUnit,
                  }),
                ),
              }
            : null,
        })),
      })),
    };
  }

  // ──────── CSV Export / Import ────────

  private csvField(v: string | null | undefined): string {
    const s = v == null ? "" : String(v);
    return '"' + s.replace(/"/g, '""') + '"';
  }

  async exportCsv(ids: number[], userId: number): Promise<string> {
    const headers = [
      "title",
      "description",
      "instructions",
      "servings",
      "cookTimeMinutes",
      "difficulty",
      "isPublic",
      "defaultLocation",
      "customCalories",
      "customProtein",
      "customCarbs",
      "customFat",
      "customFiber",
      "ingredients",
      "components",
    ].join(",");

    const rows: string[] = [headers];

    for (const id of ids) {
      const recipe = await this.getById(id, userId);
      if (!recipe) continue;

      const ing = (recipe.ingredients || []).map((i: any) => ({
        name: i.name,
        quantity: i.quantity,
        unit: i.unit,
        purpose: i.purpose ?? null,
        sortOrder: i.sortOrder ?? 0,
      }));

      const comps = (recipe.components || []).map((c: any) => ({
        name: c.name,
        sortOrder: c.sortOrder,
        isOptional: c.isOptional,
        defaultEnabled: c.defaultEnabled,
        options: c.options.map((o: any) => ({
          name: o.name,
          isDefault: o.isDefault,
          ingredientName: o.ingredient?.name ?? null,
          recipeId: o.recipeId ?? null,
          quantity: o.quantity ?? null,
          unit: o.unit ?? null,
          recipeServings: o.recipeServings ?? null,
        })),
      }));

      const fields = [
        this.csvField(recipe.title),
        this.csvField(recipe.description),
        this.csvField(recipe.instructions),
        String(recipe.servings ?? 4),
        String(recipe.cookTimeMinutes ?? ""),
        this.csvField(recipe.difficulty),
        String(recipe.isPublic),
        this.csvField(recipe.defaultLocation),
        String(recipe.customCalories ?? ""),
        String(recipe.customProtein ?? ""),
        String(recipe.customCarbs ?? ""),
        String(recipe.customFat ?? ""),
        String(recipe.customFiber ?? ""),
        this.csvField(JSON.stringify(ing)),
        this.csvField(JSON.stringify(comps)),
      ];

      rows.push(fields.join(","));
    }

    return rows.join("\n");
  }

  async exportJson(ids: number[], userId: number): Promise<any[]> {
    const recipes: any[] = [];
    for (const id of ids) {
      const recipe = await this.getById(id, userId);
      if (recipe) recipes.push(recipe);
    }
    return recipes;
  }

  private parseCsv(content: string): string[][] {
    const rows: string[][] = [];
    let i = 0;
    const n = content.length;

    while (i < n) {
      const row: string[] = [];

      while (i < n) {
        if (content[i] === '"') {
          i++; // skip opening quote
          let value = "";
          while (i < n) {
            if (content[i] === '"') {
              if (content[i + 1] === '"') {
                value += '"';
                i += 2;
              } else {
                i++; // skip closing quote
                break;
              }
            } else {
              value += content[i];
              i++;
            }
          }
          row.push(value);
        } else {
          let value = "";
          while (
            i < n &&
            content[i] !== "," &&
            content[i] !== "\n" &&
            content[i] !== "\r"
          ) {
            value += content[i];
            i++;
          }
          row.push(value);
        }

        if (i < n && content[i] === ",") {
          i++;
        } else {
          break;
        }
      }

      if (i < n && content[i] === "\r") i++;
      if (i < n && content[i] === "\n") i++;

      if (row.length > 0) rows.push(row);
    }

    return rows;
  }

  async importFromCsv(
    csvContent: string,
    userId: number,
  ): Promise<{
    importedCount: number;
    skipped: { title: string; id: number }[];
  }> {
    const rows = this.parseCsv(csvContent);
    if (rows.length < 2) return { importedCount: 0, skipped: [] };

    // Fila 0 = cabeceras, saltar
    const dataRows = rows.slice(1);
    let importedCount = 0;
    const skipped: { title: string; id: number }[] = [];

    for (const row of dataRows) {
      if (row.length < 15) continue;
      const [
        title,
        description,
        instructions,
        servingsStr,
        cookTimeStr,
        difficulty,
        isPublicStr,
        defaultLocation,
        customCalStr,
        customProtStr,
        customCarbsStr,
        customFatStr,
        customFiberStr,
        ingredientsJson,
        componentsJson,
      ] = row;

      if (!title) continue;

      // Comprobar duplicado por título
      const existing = await prisma.recipe.findFirst({
        where: { title, userId },
        select: { id: true },
      });
      if (existing) {
        skipped.push({ title, id: existing.id });
        continue;
      }

      let ingredients: any[] = [];
      let components: any[] = [];
      try {
        ingredients = ingredientsJson ? JSON.parse(ingredientsJson) : [];
        components = componentsJson ? JSON.parse(componentsJson) : [];
      } catch {
        ingredients = [];
        components = [];
      }

      const dto: CreateRecipeDto = {
        title,
        description: description || undefined,
        instructions: instructions || undefined,
        servings: parseInt(servingsStr) || 4,
        cookTimeMinutes: cookTimeStr ? parseInt(cookTimeStr) : undefined,
        difficulty: difficulty || undefined,
        isPublic: isPublicStr === "true",
        defaultLocation: defaultLocation || null,
        ingredients: ingredients.map((i: any) => ({
          name: i.name,
          quantity: Number(i.quantity) || 0,
          unit: i.unit || "g",
        })),
        components: components.map((c: any) => ({
          name: c.name,
          sortOrder: c.sortOrder,
          isOptional: c.isOptional,
          defaultEnabled: c.defaultEnabled,
          options: (c.options || []).map((o: any) => ({
            name: o.name,
            isDefault: o.isDefault,
            ingredientName: o.ingredientName || undefined,
            recipeId: o.recipeId || undefined,
            quantity: o.quantity || undefined,
            unit: o.unit || undefined,
            recipeServings: o.recipeServings || undefined,
          })),
        })),
        ...(customCalStr ? { customCalories: parseFloat(customCalStr) } : {}),
        ...(customProtStr ? { customProtein: parseFloat(customProtStr) } : {}),
        ...(customCarbsStr ? { customCarbs: parseFloat(customCarbsStr) } : {}),
        ...(customFatStr ? { customFat: parseFloat(customFatStr) } : {}),
        ...(customFiberStr ? { customFiber: parseFloat(customFiberStr) } : {}),
      } as any;

      await this.create(dto, userId);
      importedCount++;
    }

    return { importedCount, skipped };
  }

  private normalizeIngredientName(name: string | null | undefined): string {
    return (name || "").trim();
  }

  private normalizeImportResolutionKey(
    value: string | null | undefined,
  ): string {
    return this.normalizeIngredientName(value)
      .toLowerCase()
      .replace(/\s+/g, " ");
  }

  private async findVisibleIngredientByName(name: string, userId: number) {
    return prisma.ingredient.findFirst({
      where: {
        name: { equals: name, mode: "insensitive" },
        OR: [{ status: "GLOBAL" }, { createdByUserId: userId }],
      },
      select: { id: true, name: true, status: true, createdByUserId: true },
    });
  }

  private findIngredientResolution(
    ingredientResolutions: Record<
      string,
      { ingredientId?: number | null; name?: string; createNew?: boolean }
    >,
    recipeTitle: string,
    index: number,
    importedIngredientName: string,
    importedId: number | null | undefined,
  ) {
    const normalizedImportedName = this.normalizeImportResolutionKey(
      importedIngredientName,
    );
    const normalizedImportedId =
      Number.isFinite(Number(importedId)) && Number(importedId) > 0
        ? String(Number(importedId))
        : "new";
    const normalizedTitle = this.normalizeImportResolutionKey(recipeTitle);

    for (const [candidateKey, candidateResolution] of Object.entries(
      ingredientResolutions,
    )) {
      if (!candidateKey) continue;

      const normalizedKey = this.normalizeImportResolutionKey(candidateKey);
      const startsWithTitle = normalizedKey.startsWith(`${normalizedTitle}|`);
      const hasIndex = normalizedKey.includes(`|${String(index)}|`);
      const hasName = normalizedKey.includes(`|${normalizedImportedName}|`);
      const hasIdMatch =
        normalizedKey.endsWith(`|${normalizedImportedId}`) ||
        normalizedKey.endsWith(`|new`) ||
        normalizedImportedId === "new";

      if (startsWithTitle && hasIndex && hasName && hasIdMatch) {
        return candidateResolution;
      }
    }

    // Review groups the same imported ingredient across the complete recipe
    // package (root recipe + nested recipes). Reuse that single decision for
    // every occurrence, even though the key was generated from the first one.
    for (const [candidateKey, candidateResolution] of Object.entries(
      ingredientResolutions,
    )) {
      if (!candidateKey) continue;
      const normalizedKey = this.normalizeImportResolutionKey(candidateKey);
      if (normalizedKey.includes(`|${normalizedImportedName}|`)) {
        return candidateResolution;
      }
    }

    return undefined;
  }

  private rankIngredientCandidates(
    candidates: Array<{ id: number; name: string }>,
    query: string,
  ): Array<{ id: number; name: string }> {
    const normalizedQuery = this.normalizeIngredientSearchText(query);
    const queryTokens = this.getIngredientSearchTokens(query);
    const tokenMatches = (left: string, right: string) => {
      if (left === right) return true;
      const shortestLength = Math.min(left.length, right.length);
      if (shortestLength < 5) return false;
      const comparableLength = Math.min(6, shortestLength - 1);
      return left.slice(0, comparableLength) === right.slice(0, comparableLength);
    };
    const metrics = (name: string) => {
      const normalizedName = this.normalizeIngredientSearchText(name);
      const candidateTokens = this.getIngredientSearchTokens(name);
      const matches = queryTokens.filter((queryToken) =>
        candidateTokens.some((candidateToken) =>
          tokenMatches(queryToken, candidateToken),
        ),
      ).length;

      return {
        exact: normalizedName === normalizedQuery ? 1 : 0,
        matches,
        coverage: queryTokens.length > 0 ? matches / queryTokens.length : 0,
        precision:
          candidateTokens.length > 0 ? matches / candidateTokens.length : 0,
        startsWithQuery: normalizedName.startsWith(normalizedQuery) ? 1 : 0,
      };
    };

    return [...candidates].sort(
      (a, b) => {
        const aMetrics = metrics(a.name);
        const bMetrics = metrics(b.name);
        return (
          bMetrics.exact - aMetrics.exact ||
          bMetrics.matches - aMetrics.matches ||
          bMetrics.coverage - aMetrics.coverage ||
          bMetrics.precision - aMetrics.precision ||
          bMetrics.startsWithQuery - aMetrics.startsWithQuery ||
          a.name.length - b.name.length ||
          a.name.localeCompare(b.name, "es", { sensitivity: "base" })
        );
      },
    );
  }

  private normalizeIngredientSearchText(value: string): string {
    return value
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ");
  }

  private getIngredientSearchTokens(value: string): string[] {
    const ignoredTokens = new Set([
      "al",
      "and",
      "con",
      "de",
      "del",
      "el",
      "en",
      "la",
      "of",
      "para",
      "sin",
      "the",
      "with",
      "y",
    ]);
    const tokens = this.normalizeIngredientSearchText(value)
      .split(" ")
      .filter((token) => token.length >= 2 && !ignoredTokens.has(token));
    return [...new Set(tokens)];
  }

  private recommendIngredientCandidates(
    visibleIngredients: Array<{ id: number; name: string }>,
    queryNames: string[],
    primaryQuery: string,
  ): Array<{ id: number; name: string }> {
    const tokens = [
      ...new Set(
        queryNames.flatMap((queryName) =>
          this.getIngredientSearchTokens(queryName),
        ),
      ),
    ];
    const candidates = visibleIngredients.filter((ingredient) => {
      const normalizedName = this.normalizeIngredientSearchText(
        ingredient.name,
      );
      return tokens.some((token) => normalizedName.includes(token));
    });

    return this.rankIngredientCandidates(candidates, primaryQuery).slice(0, 10);
  }

  private async ensureIngredientVariantState(
    ingredientId: number,
    variantName: string | null | undefined,
    weightFactor: number | null | undefined,
    calories: number | null | undefined,
    protein: number | null | undefined,
    carbs: number | null | undefined,
    fat: number | null | undefined,
    fiber: number | null | undefined,
    updateExisting = true,
  ): Promise<number | null> {
    const safeName = this.normalizeIngredientName(variantName) || "Crudo";
    const ingredient = await prisma.ingredient.findUnique({
      where: { id: ingredientId },
      include: { variants: true },
    });
    if (!ingredient) return null;

    let variant = ingredient.variants.find(
      (v) => v.name.toLowerCase() === safeName.toLowerCase(),
    );

    if (!variant) {
      variant = await prisma.ingredientVariant.create({
        data: {
          ingredientId,
          name: safeName,
          isDefault: ingredient.variants.length === 0,
          weightFactor: weightFactor ?? 1,
          calories: calories ?? null,
          protein: protein ?? null,
          carbs: carbs ?? null,
          fat: fat ?? null,
          fiber: fiber ?? null,
        },
      });
    } else if (updateExisting) {
      variant = await prisma.ingredientVariant.update({
        where: { id: variant.id },
        data: {
          weightFactor: weightFactor ?? variant.weightFactor,
          calories: calories ?? variant.calories,
          protein: protein ?? variant.protein,
          carbs: carbs ?? variant.carbs,
          fat: fat ?? variant.fat,
          fiber: fiber ?? variant.fiber,
        },
      });
    }

    if (ingredient.variants.length === 0) {
      await prisma.ingredientVariant.updateMany({
        where: { ingredientId },
        data: { isDefault: false },
      });
      await prisma.ingredientVariant.update({
        where: { id: variant.id },
        data: { isDefault: true },
      });
    }

    return variant.id;
  }

  private isPublicImageAddress(address: string): boolean {
    if (isIP(address) === 4) {
      const [a, b] = address.split(".").map(Number);
      return !(
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        a >= 224
      );
    }
    if (isIP(address) === 6) {
      const normalized = address.toLowerCase();
      if (normalized.startsWith("::ffff:")) {
        const mappedIpv4 = normalized.slice("::ffff:".length);
        if (isIP(mappedIpv4) === 4) {
          return this.isPublicImageAddress(mappedIpv4);
        }
      }
      return !(
        normalized === "::" ||
        normalized === "::1" ||
        normalized.startsWith("fc") ||
        normalized.startsWith("fd") ||
        /^fe[89ab]/.test(normalized) ||
        normalized.startsWith("fec") ||
        normalized.startsWith("fed") ||
        normalized.startsWith("fee") ||
        normalized.startsWith("fef")
      );
    }
    return false;
  }

  private async assertPublicImageHost(url: URL): Promise<void> {
    const hostname = url.hostname.toLowerCase();
    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
      throw new Error("La imagen no puede usar una dirección local o privada.");
    }
    const addresses = isIP(hostname)
      ? [{ address: hostname }]
      : await dns.lookup(hostname, { all: true, verbatim: true });
    if (
      addresses.length === 0 ||
      addresses.some(({ address }) => !this.isPublicImageAddress(address))
    ) {
      throw new Error("La imagen no puede usar una dirección local o privada.");
    }
  }

  private async assertReachableImageUrl(imageUrl: string): Promise<void> {
    const cachedAt = this.validatedImportImageUrls.get(imageUrl);
    if (cachedAt && Date.now() - cachedAt < 10 * 60 * 1000) return;

    let currentUrl = new URL(imageUrl);
    for (let redirectCount = 0; redirectCount <= 4; redirectCount += 1) {
      if (currentUrl.protocol !== "https:") {
        throw new Error("La imageUrl debe mantener HTTPS en todos sus redireccionamientos.");
      }
      await this.assertPublicImageHost(currentUrl);

      const response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(6000),
        headers: {
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Range: "bytes=0-1023",
          "User-Agent": "MealAgenda/1.0 image-validator",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) throw new Error("La imageUrl redirige sin destino.");
        currentUrl = new URL(location, currentUrl);
        continue;
      }

      const contentType = response.headers.get("content-type") ?? "";
      await response.body?.cancel();
      if (!response.ok || !contentType.toLowerCase().startsWith("image/")) {
        throw new Error(
          `La imageUrl no devuelve una imagen válida (${response.status || "sin respuesta"}, ${contentType || "sin Content-Type"}).`,
        );
      }

      this.validatedImportImageUrls.set(imageUrl, Date.now());
      return;
    }

    throw new Error("La imageUrl tiene demasiados redireccionamientos.");
  }

  private async findWikimediaIngredientImage(
    ingredientName: string,
  ): Promise<string | null> {
    const normalizedWords = this.normalizeIngredientSearchText(ingredientName)
      .split(" ")
      .filter(Boolean);
    const queries = [
      ingredientName,
      normalizedWords.slice(0, 3).join(" "),
      normalizedWords.slice(0, 2).join(" "),
    ].filter((query, index, all) => query && all.indexOf(query) === index);

    for (const query of queries) {
      try {
        const apiUrl = new URL("https://commons.wikimedia.org/w/api.php");
        apiUrl.search = new URLSearchParams({
          action: "query",
          format: "json",
          generator: "search",
          gsrnamespace: "6",
          gsrlimit: "5",
          gsrsearch: query,
          prop: "imageinfo",
          iiprop: "url",
          iiurlwidth: "800",
          origin: "*",
        }).toString();
        await this.assertPublicImageHost(apiUrl);
        const response = await fetch(apiUrl, {
          signal: AbortSignal.timeout(6000),
          headers: {
            Accept: "application/json",
            "User-Agent": "MealAgenda/1.0 image-search",
          },
        });
        if (!response.ok) continue;
        const payload = (await response.json()) as any;
        const pages = Object.values(payload?.query?.pages ?? {}) as any[];
        for (const page of pages) {
          const candidate =
            page?.imageinfo?.[0]?.thumburl ?? page?.imageinfo?.[0]?.url;
          if (typeof candidate === "string" && candidate.startsWith("https://")) {
            return candidate;
          }
        }
      } catch {
        // Try a shorter, more reusable ingredient name before failing import.
      }
    }
    return null;
  }

  private getStableIngredientImageFallback(
    ingredientName: string,
  ): string | null {
    const normalizedName = this.normalizeIngredientSearchText(ingredientName);
    const mappings: Array<{ tokens: string[]; url: string }> = [
      {
        tokens: ["sal"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/7/78/Salt_shaker_on_white_background.jpg/500px-Salt_shaker_on_white_background.jpg",
      },
      {
        tokens: ["tomate"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/88/Bright_red_tomato_and_cross_section02.jpg/500px-Bright_red_tomato_and_cross_section02.jpg",
      },
      {
        tokens: ["cebolla"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/34/Two_colors_of_onions.jpg/500px-Two_colors_of_onions.jpg",
      },
      {
        tokens: ["ajo"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/6/60/Garlic.jpg/500px-Garlic.jpg",
      },
      {
        tokens: ["huevo"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/3/3f/Huevo_frito.jpg/500px-Huevo_frito.jpg",
      },
      {
        tokens: ["arroz"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ae/Basmati_Rice_Kolkata_2011-02-11_1054.JPG/500px-Basmati_Rice_Kolkata_2011-02-11_1054.JPG",
      },
      {
        tokens: ["queso", "mozzarella", "parmesano"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/82/Parmigiano_Reggiano_mezzano.jpg/500px-Parmigiano_Reggiano_mezzano.jpg",
      },
      {
        tokens: ["aceite"],
        url: "https://upload.wikimedia.org/wikipedia/commons/thumb/0/08/Sunflower_oil_and_sunflower.jpg/500px-Sunflower_oil_and_sunflower.jpg",
      },
    ];
    return (
      mappings.find(({ tokens }) =>
        tokens.some((token) =>
          normalizedName.split(" ").includes(token),
        ),
      )?.url ?? null
    );
  }

  private async resolveNewIngredientImageUrl(
    ingredientName: string,
    imageUrl: string | null | undefined,
  ): Promise<string> {
    if (imageUrl && mediaService.isLocalUrl(imageUrl.trim())) return imageUrl.trim();
    let publicCandidate: URL | null = null;
    if (imageUrl) {
      try {
        publicCandidate = new URL(imageUrl);
      } catch {
        publicCandidate = null;
      }
      if (publicCandidate && publicCandidate.protocol !== "https:") {
        throw new Error(
          `No se puede crear "${ingredientName}": la imageUrl debe usar HTTPS.`,
        );
      }
      if (publicCandidate) {
        // Reject private targets instead of silently replacing a potentially
        // malicious URL with a public fallback.
        await this.assertPublicImageHost(publicCandidate);
        try {
          await this.assertReachableImageUrl(publicCandidate.toString());
          return publicCandidate.toString();
        } catch {
          // A hallucinated or stale public URL can be repaired automatically.
        }
      }
    }

    const stableFallback = this.getStableIngredientImageFallback(ingredientName);
    const searchedFallback = stableFallback
      ? null
      : await this.findWikimediaIngredientImage(ingredientName);
    const genericFallback =
      "https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=900&q=80";
    for (const fallbackUrl of [
      stableFallback,
      searchedFallback,
      genericFallback,
    ]) {
      if (!fallbackUrl) continue;
      try {
        await this.assertReachableImageUrl(fallbackUrl);
        return fallbackUrl;
      } catch {
        // Keep trying deterministic fallbacks before rejecting the package.
      }
    }

    throw new Error(
      `No se puede crear "${ingredientName}": la imagen indicada no funciona y no se encontró una alternativa válida.`,
    );
  }

  private async assertCompleteNewIngredientImport(
    name: string,
    ingredientInput: any,
    imageUrl: string | null | undefined,
    variants: any[],
  ): Promise<string> {
    if (variants.length === 0) {
      throw new Error(
        `No se puede crear "${name}": falta al menos una variante nutricional completa.`,
      );
    }
    const nutritionFields = [
      "calories",
      "protein",
      "carbs",
      "fat",
      "fiber",
    ] as const;
    for (const variant of variants) {
      const variantName = this.normalizeIngredientName(variant?.name);
      const hasCompleteNutrition = nutritionFields.every((field) => {
        const value = variant?.[field];
        return typeof value === "number" && Number.isFinite(value) && value >= 0;
      });
      if (
        !variantName ||
        typeof variant?.weightFactor !== "number" ||
        !Number.isFinite(variant.weightFactor) ||
        variant.weightFactor <= 0 ||
        !hasCompleteNutrition
      ) {
        throw new Error(
          `No se puede crear "${name}": cada variante debe incluir nombre, weightFactor y calories, protein, carbs, fat y fiber numéricos.`,
        );
      }
    }
    if (!variants.some((variant) => variant?.isDefault === true)) {
      throw new Error(
        `No se puede crear "${name}": una variante debe llevar isDefault: true.`,
      );
    }

    const recipeUnit = String(ingredientInput?.unit ?? "")
      .trim()
      .toLowerCase();
    if (recipeUnit && recipeUnit !== "g" && recipeUnit !== "ml") {
      const conversions = Array.isArray(ingredientInput?.conversions)
        ? ingredientInput.conversions
        : Array.isArray(ingredientInput?.ingredient?.conversions)
          ? ingredientInput.ingredient.conversions
          : [];
      const matchingConversion = conversions.find(
        (conversion: any) =>
          String(conversion?.unitName ?? "")
            .trim()
            .toLowerCase() === recipeUnit &&
          typeof conversion?.gramsPerUnit === "number" &&
          Number.isFinite(conversion.gramsPerUnit) &&
          conversion.gramsPerUnit > 0,
      );
      if (!matchingConversion) {
        throw new Error(
          `No se puede crear "${name}": la unidad "${recipeUnit}" necesita una conversión gramsPerUnit válida.`,
        );
      }
    }

    return this.resolveNewIngredientImageUrl(name, imageUrl);
  }

  private async ensureIngredientImportData(
    ingredientInput: any,
    userId: number,
    options: {
      ingredientId?: number | null;
      createNew?: boolean;
      preferredName?: string;
      createdIngredientIds?: Set<number>;
    } = {},
  ): Promise<{
    ingredientId: number;
    variantId: number | null;
    cookedVariantId: number | null;
    unit: string;
  }> {
    const rawName =
      options?.preferredName ??
      ingredientInput?.ingredientName ??
      ingredientInput?.name ??
      ingredientInput?.ingredient?.name ??
      "";
    const name = this.normalizeIngredientName(rawName);
    if (!name) {
      throw new Error("El ingrediente importado no tiene nombre");
    }

    const requestedBaseUnit = String(
      ingredientInput?.ingredientBaseUnit ??
        ingredientInput?.ingredient?.unit ??
        (ingredientInput?.unit === "ml" ? "ml" : "g"),
    )
      .trim()
      .toLowerCase();
    // New catalog ingredients use the same base-unit contract as the regular
    // creation form. A recipe-facing unit such as "ud" or "diente" is not a
    // nutritional base unit and must be represented through a conversion.
    const ingredientUnit = requestedBaseUnit === "ml" ? "ml" : "g";
    let imageUrl =
      ingredientInput?.imageUrl ??
      ingredientInput?.ingredient?.imageUrl ??
      null;

    const explicitIngredientId =
      options.ingredientId ??
      ingredientInput?.id ??
      ingredientInput?.ingredientId ??
      ingredientInput?.ingredient?.id ??
      null;

    let ingredient = explicitIngredientId
      ? await prisma.ingredient.findUnique({
          where: { id: explicitIngredientId },
          include: { variants: true, conversions: true },
        })
      : null;
    let createdIngredient = false;

    if (
      ingredient &&
      ingredient.status === "PRIVATE" &&
      ingredient.createdByUserId !== null &&
      ingredient.createdByUserId !== userId
    ) {
      ingredient = null;
    }

    const explicitVariantRows = Array.isArray(ingredientInput?.variants)
      ? ingredientInput.variants
      : Array.isArray(ingredientInput?.ingredient?.variants)
        ? ingredientInput.ingredient.variants
        : [];

    const fallbackVariantNames =
      explicitVariantRows.length > 0
        ? explicitVariantRows
            .map((variant: any) => this.normalizeIngredientName(variant?.name))
            .filter(Boolean)
        : [
            this.normalizeIngredientName(
              ingredientInput?.variantName ??
                ingredientInput?.variant?.name ??
                ingredientInput?.state ??
                ingredientInput?.ingredient?.variantName ??
                ingredientInput?.cookedVariantName ??
                ingredientInput?.cookedVariant?.name ??
                "Crudo",
            ) || "Crudo",
          ];

    const defaultVariantPayload =
      fallbackVariantNames.length > 0
        ? fallbackVariantNames.map((variantName: string, index: number) => ({
            name: variantName,
            isDefault: index === 0,
            weightFactor: 1,
            calories: null,
            protein: null,
            carbs: null,
            fat: null,
            fiber: null,
          }))
        : [{ name: "Crudo", isDefault: true, weightFactor: 1 }];

    if (!ingredient && options.createNew) {
      // The review can become stale (or the same name can occur more than once
      // in an import). Reuse an exact visible match instead of creating a
      // second ingredient with the same name.
      ingredient = await prisma.ingredient.findFirst({
        where: {
          name: { equals: name, mode: "insensitive" },
          OR: [{ status: "GLOBAL" }, { createdByUserId: userId }],
        },
        include: { variants: true, conversions: true },
      });
    }

    if (!ingredient && options.createNew) {
      if (requestedBaseUnit !== "g" && requestedBaseUnit !== "ml") {
        throw new Error(
          `La unidad base "${requestedBaseUnit}" de "${name}" no es válida. Usa g o ml y declara otras unidades como conversiones.`,
        );
      }
      imageUrl = await this.assertCompleteNewIngredientImport(
        name,
        ingredientInput,
        imageUrl,
        explicitVariantRows,
      );
      ingredient = await prisma.ingredient.create({
        data: {
          name,
          unit: ingredientUnit,
          status: "PRIVATE",
          createdByUserId: userId,
          imageUrl: imageUrl?.trim() || null,
          variants: {
            create: defaultVariantPayload,
          },
        },
        include: { variants: true, conversions: true },
      });
      createdIngredient = true;
      options.createdIngredientIds?.add(ingredient.id);
    }

    if (!ingredient) {
      ingredient = await prisma.ingredient.findFirst({
        where: {
          name: { equals: name, mode: "insensitive" },
          OR: [{ status: "GLOBAL" }, { createdByUserId: userId }],
        },
        include: { variants: true, conversions: true },
      });
    }

    if (!ingredient) {
      throw new Error(
        `El ingrediente "${name}" no existe y no se ha marcado como nuevo para crearlo durante la importación.`,
      );
    }

    // Reusing a catalog ingredient must not let imported/AI-generated data
    // overwrite its existing image. Catalog edits remain an explicit action in
    // the ingredient form.
    if (
      createdIngredient &&
      imageUrl &&
      imageUrl.trim() &&
      ingredient.imageUrl !== imageUrl.trim()
    ) {
      ingredient = await prisma.ingredient.update({
        where: { id: ingredient.id },
        data: { imageUrl: imageUrl.trim() },
        include: { variants: true, conversions: true },
      });
    }

    if (!ingredient.variants || ingredient.variants.length === 0) {
      await prisma.ingredientVariant.create({
        data: {
          ingredientId: ingredient.id,
          name: "Crudo",
          isDefault: true,
          weightFactor: 1,
        },
      });
    }

    const availableConversions = Array.isArray(ingredientInput?.conversions)
      ? ingredientInput.conversions
      : Array.isArray(ingredientInput?.ingredient?.conversions)
        ? ingredientInput.ingredient.conversions
        : [];

    // Import every declared state, not only the state selected by the recipe,
    // so its complete nutritional definition is preserved.
    for (const [index, variantInput] of explicitVariantRows.entries()) {
      const variantName = this.normalizeIngredientName(variantInput?.name);
      if (!variantName) continue;
      await this.ensureIngredientVariantState(
        ingredient.id,
        variantName,
        Number(variantInput?.weightFactor ?? 1) || 1,
        variantInput?.calories ?? null,
        variantInput?.protein ?? null,
        variantInput?.carbs ?? null,
        variantInput?.fat ?? null,
        variantInput?.fiber ?? null,
        createdIngredient,
      );
      if (
        createdIngredient &&
        (variantInput?.isDefault === true ||
          (index === 0 &&
            !explicitVariantRows.some((v: any) => v?.isDefault)))
      ) {
        await prisma.ingredientVariant.updateMany({
          where: { ingredientId: ingredient.id },
          data: { isDefault: false },
        });
        await prisma.ingredientVariant.updateMany({
          where: { ingredientId: ingredient.id, name: variantName },
          data: { isDefault: true },
        });
      }
    }

    for (const conversion of availableConversions) {
      if (!conversion || !conversion.unitName) continue;
      const unitName = String(conversion.unitName).trim();
      const gramsPerUnit = Number(conversion.gramsPerUnit ?? 0);
      if (!unitName || !Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0)
        continue;

      const existingConversion = ingredient.conversions.find(
        (c) => c.unitName.toLowerCase() === unitName.toLowerCase(),
      );
      if (existingConversion) {
        if (createdIngredient) {
          await prisma.unitConversion.update({
            where: { id: existingConversion.id },
            data: { gramsPerUnit },
          });
        }
      } else {
        await prisma.unitConversion.create({
          data: {
            ingredientId: ingredient.id,
            unitName,
            gramsPerUnit,
          },
        });
      }
    }

    const purchaseVariantName =
      ingredientInput?.variantName ??
      ingredientInput?.variant?.name ??
      ingredientInput?.state ??
      (ingredientInput?.cookedVariantName ? "Crudo" : null) ??
      ingredientInput?.ingredient?.variantName ??
      null;
    const cookedVariantName =
      ingredientInput?.cookedVariantName ??
      ingredientInput?.cookedVariant?.name ??
      ingredientInput?.ingredient?.cookedVariantName ??
      null;

    let variantId: number | null = null;
    if (purchaseVariantName) {
      variantId = await this.ensureIngredientVariantState(
        ingredient.id,
        purchaseVariantName,
        ingredientInput?.variant?.weightFactor ??
          ingredientInput?.weightFactor ??
          1,
        ingredientInput?.variant?.calories ?? ingredientInput?.calories ?? null,
        ingredientInput?.variant?.protein ?? ingredientInput?.protein ?? null,
        ingredientInput?.variant?.carbs ?? ingredientInput?.carbs ?? null,
        ingredientInput?.variant?.fat ?? ingredientInput?.fat ?? null,
        ingredientInput?.variant?.fiber ?? ingredientInput?.fiber ?? null,
        createdIngredient,
      );
    } else {
      const defaultVariant =
        ingredient.variants.find((v) => v.isDefault) || ingredient.variants[0];
      variantId = defaultVariant?.id ?? null;
    }

    let cookedVariantId: number | null = null;
    if (cookedVariantName) {
      cookedVariantId = await this.ensureIngredientVariantState(
        ingredient.id,
        cookedVariantName,
        ingredientInput?.cookedVariant?.weightFactor ??
          ingredientInput?.weightFactor ??
          1,
        ingredientInput?.cookedVariant?.calories ?? null,
        ingredientInput?.cookedVariant?.protein ?? null,
        ingredientInput?.cookedVariant?.carbs ?? null,
        ingredientInput?.cookedVariant?.fat ?? null,
        ingredientInput?.cookedVariant?.fiber ?? null,
        createdIngredient,
      );
    }

    if (!variantId && ingredient.variants.length > 0) {
      variantId =
        ingredient.variants.find((v) => v.isDefault)?.id ??
        ingredient.variants[0].id;
    }

    return {
      ingredientId: ingredient.id,
      variantId,
      cookedVariantId,
      unit: ingredient.unit || ingredientUnit,
    };
  }

  private normalizeRecipeImportPayload(recipesInput: any[] | any): any[] {
    return Array.isArray(recipesInput)
      ? recipesInput
      : Array.isArray(recipesInput?.recipes)
        ? recipesInput.recipes
        : Array.isArray(recipesInput?.data)
          ? recipesInput.data
          : recipesInput &&
              typeof recipesInput === "object" &&
              (recipesInput.title || recipesInput.id)
            ? [recipesInput]
            : [];
  }

  private normalizeRecipeImportDifficulty(value: unknown): string | undefined {
    if (value == null || String(value).trim() === "") return undefined;

    const normalized = String(value)
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const aliases: Record<string, "easy" | "medium" | "hard"> = {
      easy: "easy",
      facil: "easy",
      medium: "medium",
      media: "medium",
      medio: "medium",
      hard: "hard",
      dificil: "hard",
    };
    const difficulty = aliases[normalized];
    if (!difficulty) {
      throw new Error(
        `La dificultad "${String(value)}" no es válida. Usa easy, medium o hard.`,
      );
    }
    return difficulty;
  }

  private collectRecipeIngredientEntries(
    recipe: any,
  ): Array<{ recipeTitle: string; index: number; ingredientInput: any }> {
    const entries: Array<{
      recipeTitle: string;
      index: number;
      ingredientInput: any;
    }> = [];
    const seen = new Set<object>();
    const seenEntries = new Set<string>();

    const visitRecipe = (node: any, fallbackTitle?: string) => {
      if (!node || typeof node !== "object" || seen.has(node)) return;
      seen.add(node);

      const recipeTitle =
        this.normalizeIngredientName(
          String(node.title ?? fallbackTitle ?? "Receta sin título").trim(),
        ) || "Receta sin título";

      let localIndex = 0;
      for (const ingredientInput of Array.isArray(node.ingredients)
        ? node.ingredients
        : []) {
        const key = `${recipeTitle}|ingredients|${localIndex}|${this.normalizeIngredientName(
          ingredientInput?.ingredientName ??
            ingredientInput?.name ??
            ingredientInput?.ingredient?.name ??
            "",
        )}`;
        if (!seenEntries.has(key)) {
          seenEntries.add(key);
          entries.push({ recipeTitle, index: localIndex, ingredientInput });
        }
        localIndex += 1;
      }

      for (const component of Array.isArray(node.components)
        ? node.components
        : []) {
        if (
          typeof component?.recipe === "object" &&
          (component.recipe?.title || component.recipe?.id)
        ) {
          visitRecipe(
            component.recipe,
            component.recipe.title ?? recipeTitle,
          );
        }
        for (const option of Array.isArray(component?.options)
          ? component.options
          : []) {
          const ingredientName = this.normalizeIngredientName(
            option?.ingredientName ??
              option?.ingredient?.name ??
              option?.ingredient?.ingredientName,
          );

          if (ingredientName) {
            const key = `${recipeTitle}|component|${localIndex}|${ingredientName}`;
            if (!seenEntries.has(key)) {
              seenEntries.add(key);
              entries.push({
                recipeTitle,
                index: localIndex,
                ingredientInput: option,
              });
            }
            localIndex += 1;
          }

          if (option && typeof option === "object") {
            if (
              typeof option.recipe === "object" &&
              (option.recipe?.title || option.recipe?.id)
            ) {
              visitRecipe(option.recipe, option.recipe.title ?? recipeTitle);
            }
            if (
              typeof option.ingredient === "object" &&
              (option.ingredient?.name || option.ingredient?.id)
            ) {
              const nestedIngredient = option.ingredient;
              const nestedKey = `${recipeTitle}|nested|${localIndex}|${this.normalizeIngredientName(
                nestedIngredient?.name ?? "",
              )}`;
              if (!seenEntries.has(nestedKey)) {
                seenEntries.add(nestedKey);
                entries.push({
                  recipeTitle,
                  index: localIndex,
                  ingredientInput: {
                    ...nestedIngredient,
                    ingredientName: nestedIngredient.name,
                    name: nestedIngredient.name,
                  },
                });
              }
              localIndex += 1;
            }
          }
        }
      }

      for (const value of Object.values(node)) {
        if (!value || typeof value !== "object") continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            const candidateItem = item as any;
            if (!candidateItem || typeof candidateItem !== "object") continue;
            if (
              this.normalizeIngredientName(
                candidateItem?.ingredientName ??
                  candidateItem?.name ??
                  candidateItem?.ingredient?.name ??
                  "",
              )
            ) {
              continue;
            }
            if (
              candidateItem?.title ||
              candidateItem?.ingredients ||
              candidateItem?.components ||
              candidateItem?.recipe
            ) {
              visitRecipe(
                candidateItem,
                candidateItem.title ?? fallbackTitle ?? recipeTitle,
              );
            }
          }
          continue;
        }

        const candidateValue = value as any;
        if (
          candidateValue?.title ||
          candidateValue?.ingredients ||
          candidateValue?.components ||
          candidateValue?.recipe
        ) {
          visitRecipe(
            candidateValue,
            candidateValue.title ?? fallbackTitle ?? recipeTitle,
          );
        }
      }
    };

    visitRecipe(recipe);
    return entries;
  }

  private collectRootRecipeIngredientEntries(
    recipe: any,
  ): Array<{ recipeTitle: string; index: number; ingredientInput: any }> {
    const entries: Array<{
      recipeTitle: string;
      index: number;
      ingredientInput: any;
    }> = [];
    const recipeTitle =
      this.normalizeIngredientName(
        String(recipe?.title ?? "Receta sin título").trim(),
      ) || "Receta sin título";

    for (const [index, ingredientInput] of Array.isArray(recipe?.ingredients)
      ? recipe.ingredients.entries()
      : []) {
      entries.push({ recipeTitle, index, ingredientInput });
    }

    return entries;
  }

  async reviewImportJson(
    recipesInput: any[] | any,
    userId: number,
  ): Promise<{
    needsReview: boolean;
    conflicts: Array<{
      key: string;
      recipeTitle: string;
      ingredientName: string;
      importedId: number | null;
      importedName: string;
      candidates: Array<{ id: number; name: string }>;
    }>;
  }> {
    const recipes = this.normalizeRecipeImportPayload(recipesInput);
    const conflicts: Array<{
      key: string;
      recipeTitle: string;
      ingredientName: string;
      importedId: number | null;
      importedName: string;
      candidates: Array<{ id: number; name: string }>;
    }> = [];
    const seenConflictValues = new Set<string>();
    const visibleIngredients = await prisma.ingredient.findMany({
      where: { OR: [{ status: "GLOBAL" }, { createdByUserId: userId }] },
      select: { id: true, name: true },
    });

    for (const recipe of recipes) {
      if (!recipe || !recipe.title) continue;

      for (const {
        recipeTitle,
        index,
        ingredientInput,
      } of this.collectRecipeIngredientEntries(recipe)) {
        const importedName = this.normalizeIngredientName(
          ingredientInput?.ingredientName ??
            ingredientInput?.name ??
            ingredientInput?.ingredient?.name,
        );
        if (!importedName) continue;

        const importedId = Number(
          ingredientInput?.id ??
            ingredientInput?.ingredientId ??
            ingredientInput?.ingredient?.id ??
            ingredientInput?.ingredient_base_id ??
            NaN,
        );

        const key = `${this.normalizeImportResolutionKey(recipeTitle)}|${index}|${this.normalizeImportResolutionKey(importedName)}|${Number.isFinite(importedId) && importedId > 0 ? importedId : "new"}`;
        const dedupeKey = this.normalizeImportResolutionKey(importedName);

        let ingredientById: {
          id: number;
          name: string;
          status: string;
          createdByUserId: number | null;
        } | null = null;
        if (Number.isFinite(importedId) && importedId > 0) {
          ingredientById = await prisma.ingredient.findUnique({
            where: { id: importedId },
            select: {
              id: true,
              name: true,
              status: true,
              createdByUserId: true,
            },
          });
        }

        if (
          ingredientById &&
          ingredientById.status === "PRIVATE" &&
          ingredientById.createdByUserId !== null &&
          ingredientById.createdByUserId !== userId
        ) {
          if (seenConflictValues.has(dedupeKey)) continue;
          seenConflictValues.add(dedupeKey);
          conflicts.push({
            key,
            recipeTitle,
            ingredientName: importedName,
            importedId: ingredientById.id,
            importedName: ingredientById.name,
            candidates: [],
          });
          continue;
        }

        if (
          ingredientById &&
          this.normalizeImportResolutionKey(ingredientById.name) !==
            this.normalizeImportResolutionKey(importedName)
        ) {
          const candidates = this.recommendIngredientCandidates(
            visibleIngredients,
            [importedName, ingredientById.name],
            importedName,
          );

          if (seenConflictValues.has(dedupeKey)) continue;
          seenConflictValues.add(dedupeKey);
          conflicts.push({
            key,
            recipeTitle,
            ingredientName: importedName,
            importedId: ingredientById.id,
            importedName: ingredientById.name,
            candidates,
          });
          continue;
        }

        if (!ingredientById) {
          const candidates = this.recommendIngredientCandidates(
            visibleIngredients,
            [importedName],
            importedName,
          );

          const matchingPrivateIngredient = await prisma.ingredient.findFirst({
            where: {
              name: { equals: importedName, mode: "insensitive" },
              status: "PRIVATE",
              createdByUserId: { not: userId },
            },
            select: { id: true, name: true, createdByUserId: true },
          });

          const safeCandidate = candidates.find(
            (c) =>
              this.normalizeImportResolutionKey(c.name) ===
              this.normalizeImportResolutionKey(importedName),
          );

          if (!safeCandidate || matchingPrivateIngredient) {
            if (seenConflictValues.has(dedupeKey)) continue;
            seenConflictValues.add(dedupeKey);
            conflicts.push({
              key,
              recipeTitle,
              ingredientName: importedName,
              importedId: matchingPrivateIngredient?.id ?? null,
              importedName: matchingPrivateIngredient?.name ?? importedName,
              candidates,
            });
          }
        }
      }
    }

    return { needsReview: conflicts.length > 0, conflicts };
  }

  async importFromJson(
    recipesInput: any[] | any,
    userId: number,
    ingredientResolutions: Record<
      string,
      { ingredientId?: number | null; name?: string; createNew?: boolean }
    > = {},
    importStack: Set<string> = new Set(),
    importContext?: RecipeImportContext,
  ): Promise<{
    importedCount: number;
    skipped: { title: string; id: number }[];
  }> {
    const recipes = this.normalizeRecipeImportPayload(recipesInput);
    const isRootImport = !importContext;
    const context: RecipeImportContext = importContext ?? {
      createdRecipeIds: new Set<number>(),
      createdIngredientIds: new Set<number>(),
    };

    let importedCount = 0;
    const skipped: { title: string; id: number }[] = [];

    try {
      for (const recipe of recipes) {
      if (!recipe || !recipe.title) continue;
      const title = String(recipe.title).trim();
      const normalizedTitle = this.normalizeImportResolutionKey(title);
      if (importStack.has(normalizedTitle)) {
        throw new Error(
          `Se ha detectado una referencia circular en la receta anidada "${title}".`,
        );
      }
      const nestedImportStack = new Set(importStack).add(normalizedTitle);
      const difficulty = this.normalizeRecipeImportDifficulty(
        recipe.difficulty,
      );
      const existing = await prisma.recipe.findFirst({
        where: { title: { equals: title, mode: "insensitive" }, userId },
        select: { id: true },
      });
      if (existing) {
        skipped.push({ title, id: existing.id });
        continue;
      }

      const dtoIngredients: any[] = [];
      for (const {
        recipeTitle,
        index,
        ingredientInput,
      } of this.collectRootRecipeIngredientEntries(recipe)) {
        const importedIngredientName = this.normalizeIngredientName(
          ingredientInput?.ingredientName ??
            ingredientInput?.name ??
            ingredientInput?.ingredient?.name,
        );
        const resolution = this.findIngredientResolution(
          ingredientResolutions,
          recipeTitle,
          index,
          importedIngredientName,
          Number(
            ingredientInput?.id ??
              ingredientInput?.ingredientId ??
              ingredientInput?.ingredient?.id ??
              0,
          ) || null,
        );

        const normalizedIngredientInput = {
          ...ingredientInput,
          imageUrl:
            ingredientInput?.imageUrl ??
            ingredientInput?.ingredient?.imageUrl ??
            undefined,
          ingredientName:
            resolution?.name ??
            ingredientInput?.ingredientName ??
            ingredientInput?.name ??
            ingredientInput?.ingredient?.name,
          name:
            resolution?.name ??
            ingredientInput?.name ??
            ingredientInput?.ingredient?.name,
          ingredient: {
            ...(ingredientInput?.ingredient ?? {}),
            ...(resolution?.ingredientId
              ? { id: resolution.ingredientId }
              : {}),
            ...(resolution?.name ? { name: resolution.name } : {}),
            ...(ingredientInput?.imageUrl ||
            ingredientInput?.ingredient?.imageUrl
              ? {
                  imageUrl:
                    ingredientInput?.imageUrl ??
                    ingredientInput?.ingredient?.imageUrl,
                }
              : {}),
          },
          ...(resolution?.ingredientId
            ? {
                id: resolution.ingredientId,
                ingredientId: resolution.ingredientId,
              }
            : {}),
        };

        const resolved = await this.ensureIngredientImportData(
          normalizedIngredientInput,
          userId,
          {
            ingredientId: resolution?.ingredientId ?? null,
            createNew: Boolean(resolution?.createNew),
            preferredName: resolution?.name ?? importedIngredientName,
            createdIngredientIds: context.createdIngredientIds,
          },
        );
        const dtoIngredient = {
          // Always carry the ID returned by the resolver. This is especially
          // important for "create new", whose resolution did not have an ID
          // before ensureIngredientImportData ran.
          ingredientId: resolved.ingredientId,
          name: this.normalizeIngredientName(
            resolution?.name ??
              ingredientInput?.ingredientName ??
              ingredientInput?.name ??
              ingredientInput?.ingredient?.name,
          ),
          quantity: Number(ingredientInput?.quantity ?? 0) || 0,
          unit: ingredientInput?.unit || resolved.unit || "g",
          variantId: resolved.variantId ?? undefined,
          variantName:
            ingredientInput?.variantName ??
            ingredientInput?.variant?.name ??
            ingredientInput?.state ??
            undefined,
          cookedVariantId: resolved.cookedVariantId ?? undefined,
          cookedVariantName:
            ingredientInput?.cookedVariantName ??
            ingredientInput?.cookedVariant?.name ??
            undefined,
        };

        const duplicate = dtoIngredients.find(
          (item) => item.ingredientId === resolved.ingredientId,
        );
        if (duplicate) {
          if (
            String(duplicate.unit).trim().toLowerCase() !==
            String(dtoIngredient.unit).trim().toLowerCase()
          ) {
            throw new Error(
              `El ingrediente "${dtoIngredient.name}" aparece más de una vez con unidades distintas. Unifica las unidades antes de importar.`,
            );
          }
          duplicate.quantity += dtoIngredient.quantity;
        } else {
          dtoIngredients.push(dtoIngredient);
        }
      }

      let componentIngredientIndex = Array.isArray(recipe.ingredients)
        ? recipe.ingredients.length
        : 0;
      const dtoComponents: any[] = [];
      for (const c of recipe.components || []) {
        const componentOptions = Array.isArray(c.options)
          ? c.options
          : c.recipe
            ? [
                {
                  name: c.name,
                  isDefault: true,
                  recipe: c.recipe,
                  recipeServings:
                    c.recipeServings ?? c.recipe?.servings ?? undefined,
                },
              ]
            : [];

        const options: any[] = [];
        for (const o of componentOptions) {
          let nestedRecipeId = o.recipeId ?? undefined;
          if (o?.recipe && typeof o.recipe === "object") {
            const nestedResult = await this.importFromJson(
              [o.recipe],
              userId,
              ingredientResolutions,
              nestedImportStack,
              context,
            );
            importedCount += nestedResult.importedCount;
            skipped.push(...nestedResult.skipped);

            const nestedRecipe = await prisma.recipe.findFirst({
              where: {
                userId,
                title: {
                  equals: String(o.recipe.title).trim(),
                  mode: "insensitive",
                },
              },
              select: { id: true, servings: true },
            });
            if (!nestedRecipe) {
              throw new Error(
                `No se pudo crear ni localizar la receta anidada "${String(o.recipe.title)}".`,
              );
            }
            nestedRecipeId = nestedRecipe.id;
          }

          const ingredientName =
            o?.ingredientName ?? o?.ingredient?.name ?? undefined;
          const ingredientIndex = ingredientName
            ? componentIngredientIndex++
            : -1;
          const resolution = ingredientName
            ? this.findIngredientResolution(
                ingredientResolutions,
                title,
                ingredientIndex,
                ingredientName,
                Number(
                  o?.id ?? o?.ingredientId ?? o?.ingredient?.id ?? 0,
                ) || null,
              )
            : undefined;
          const resolved = ingredientName
            ? await this.ensureIngredientImportData(
                {
                  ...o,
                  ingredientName: resolution?.name ?? ingredientName,
                  ...(resolution?.ingredientId
                    ? {
                        id: resolution.ingredientId,
                        ingredientId: resolution.ingredientId,
                      }
                    : {}),
                  unit: o.unit ?? o.ingredient?.unit ?? "g",
                },
                userId,
                {
                  ingredientId: resolution?.ingredientId ?? null,
                  createNew: Boolean(resolution?.createNew),
                  preferredName: resolution?.name ?? ingredientName,
                  createdIngredientIds: context.createdIngredientIds,
                },
              )
            : null;

          options.push({
            name: o.name,
            isDefault: Boolean(o.isDefault),
            recipeId: nestedRecipeId,
            ingredientName: resolution?.name ?? ingredientName,
            quantity: o.quantity ?? undefined,
            unit: o.unit ?? undefined,
            recipeServings:
              o.recipeServings ?? o.recipe?.servings ?? undefined,
            ingredientId: resolved?.ingredientId ?? undefined,
            variantId: resolved?.variantId ?? undefined,
            cookedVariantId: resolved?.cookedVariantId ?? undefined,
          });
        }

        dtoComponents.push({
          name: c.name,
          sortOrder: c.sortOrder ?? 0,
          isOptional: Boolean(c.isOptional),
          defaultEnabled: c.defaultEnabled !== false,
          options,
        });
      }

      const dto: CreateRecipeDto = {
        title,
        description: recipe.description || undefined,
        instructions: recipe.instructions || undefined,
        servings: recipe.servings ?? 4,
        cookTimeMinutes: recipe.cookTimeMinutes ?? undefined,
        difficulty,
        isPublic: Boolean(recipe.isPublic),
        defaultLocation: recipe.defaultLocation || undefined,
        imageUrl: recipe.imageUrl || undefined,
        ingredients: dtoIngredients,
        components: dtoComponents,
        ...(recipe.customCalories != null
          ? { customCalories: Number(recipe.customCalories) }
          : {}),
        ...(recipe.customProtein != null
          ? { customProtein: Number(recipe.customProtein) }
          : {}),
        ...(recipe.customCarbs != null
          ? { customCarbs: Number(recipe.customCarbs) }
          : {}),
        ...(recipe.customFat != null
          ? { customFat: Number(recipe.customFat) }
          : {}),
        ...(recipe.customFiber != null
          ? { customFiber: Number(recipe.customFiber) }
          : {}),
      } as any;

      try {
        const createdRecipe = await this.create(dto, userId);
        context.createdRecipeIds.add(createdRecipe.id);
        importedCount += 1;
      } catch (error) {
        // create() builds the recipe and its relations in several steps. If a
        // later relation fails, never leave a half-imported recipe behind.
        const partialRecipe = await prisma.recipe.findFirst({
          where: {
            userId,
            title: { equals: title, mode: "insensitive" },
          },
          select: { id: true },
        });
        if (partialRecipe) {
          await prisma.recipe.delete({ where: { id: partialRecipe.id } });
        }
        throw error;
      }
      }

      return { importedCount, skipped };
    } catch (error) {
      if (isRootImport) {
        await this.rollbackFailedRecipeImport(context, userId);
      }
      throw error;
    }
  }

  private async rollbackFailedRecipeImport(
    context: RecipeImportContext,
    userId: number,
  ): Promise<void> {
    const recipeIds = [...context.createdRecipeIds];
    const ingredientIds = [...context.createdIngredientIds];

    if (recipeIds.length > 0) {
      await prisma.recipe.deleteMany({
        where: { id: { in: recipeIds }, userId },
      });
    }
    if (ingredientIds.length > 0) {
      await prisma.ingredient.deleteMany({
        where: {
          id: { in: ingredientIds },
          createdByUserId: userId,
          recipes: { none: {} },
          componentOptions: { none: {} },
        },
      });
    }
  }
}

export const recipeService = new RecipeService();
