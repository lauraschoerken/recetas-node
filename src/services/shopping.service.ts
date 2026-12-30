import { PrismaClient } from "@prisma/client";
import {
  ShoppingItem,
  WeekPlanWithDetails,
  CreateWeekPlanDto,
  ManualWeekPlanPatch,
} from "../domain";
import { Prisma } from "@prisma/client";
import { alertService } from "./alert.service";
import { visibleIngredientWhere } from "../utils/ingredientVisibility";
import { isCalendarDay, weekPlanDay, weekPlanFingerprint } from "../utils/weekPlanContract";

const prisma = new PrismaClient();

export class ShoppingService {
  private async getRecipeSnapshot(recipeId: number, prisma: Prisma.TransactionClient) {
    const revision = await prisma.recipeRevision.findFirst({
      where: { recipeId },
      orderBy: { version: "desc" },
      select: { snapshot: true },
    });
    if (revision) return revision.snapshot;
    const recipe = await prisma.recipe.findUnique({
      where: { id: recipeId },
      select: {
        id: true,
        title: true,
        description: true,
        imageUrl: true,
        servings: true,
        customCalories: true,
        customProtein: true,
        customCarbs: true,
        customFat: true,
        customFiber: true,
      },
    });
    return recipe;
  }

  private weekPlanInclude = {
    ingredient: {
      include: {
        conversions: true,
        variants: true,
      },
    },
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
              },
            },
          },
        },
      },
    },
    selections: {
      include: {
        option: {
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
                    cookedVariant: true,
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
            cookedVariant: true,
          },
        },
      },
    },
  };

  private async getSharingContext(userId: number): Promise<{
    householdId: number | null;
    memberUserIds: number[];
    shareHome: boolean;
    shareShopping: boolean;
  }> {
    const member = await prisma.householdMember.findFirst({
      where: { userId },
      select: { householdId: true },
    });

    if (!member?.householdId) {
      return {
        householdId: null,
        memberUserIds: [userId],
        shareHome: false,
        shareShopping: false,
      };
    }

    const household = await prisma.household.findUnique({
      where: { id: member.householdId },
      select: { shareHome: true, shareShopping: true },
    });

    const members = await prisma.householdMember.findMany({
      where: { householdId: member.householdId },
      select: { userId: true },
    });

    return {
      householdId: member.householdId,
      memberUserIds: members.map((m) => m.userId),
      shareHome: !!household?.shareHome,
      shareShopping: !!household?.shareShopping,
    };
  }

  async getWeekPlan(
    userId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<WeekPlanWithDetails[]> {
    const plans = await prisma.weekPlan.findMany({
      where: {
        userId,
        plannedDate: {
          gte: startDate,
          lte: endDate,
        },
      },
      include: this.weekPlanInclude,
      orderBy: [{ plannedDate: "asc" }, { id: "asc" }],
    });

    return plans.map((plan) => this.mapWeekPlanWithDetails(plan));
  }

  async addToWeekPlan(
    data: CreateWeekPlanDto,
    userId: number,
    key?: string,
  ) {
    return this.writeWeekPlan(
      userId, "create", key, data,
      (tx) => this.createWeekPlanEntry(data, userId, tx),
      (entry) => [entry.id], ([entry]) => entry,
    );
  }

  private async writeWeekPlan<T>(
    userId: number,
    operation: "create" | "import",
    key: string | undefined,
    input: unknown,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
    getEntryIds: (result: T) => number[],
    replay: (entries: WeekPlanWithDetails[]) => T,
  ): Promise<T> {
    return prisma.$transaction(async (tx) => {
      if (key === undefined) return write(tx);

      const identity = { userId, operation, key };
      const fingerprint = weekPlanFingerprint(input);
      // An insertion for the same key waits for the competing transaction.
      const claim = await tx.weekPlanRequest.createMany({
        data: { ...identity, fingerprint },
        skipDuplicates: true,
      });
      if (!claim.count) {
        const previous = await tx.weekPlanRequest.findUniqueOrThrow({
          where: { userId_operation_key: identity },
        });
        if (previous.fingerprint !== fingerprint) {
          throw { httpCode: 409, message: "Idempotency-Key ya se usó con otros datos" };
        }
        const plans = await tx.weekPlan.findMany({
          where: { userId, id: { in: previous.entryIds } },
          include: this.weekPlanInclude,
        });
        const plansById = new Map(plans.map((plan) => [plan.id, plan]));
        if (plansById.size !== previous.entryIds.length) {
          throw { httpCode: 410, message: "La operación ya se guardó y alguna entrada fue eliminada" };
        }
        return replay(previous.entryIds.map((id) => this.mapWeekPlanWithDetails(plansById.get(id)!)));
      }

      const result = await write(tx);
      await tx.weekPlanRequest.update({
        where: { userId_operation_key: identity },
        data: { entryIds: getEntryIds(result) },
      });
      return result;
    }, { timeout: 30_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  private async createWeekPlanEntry(
    data: CreateWeekPlanDto,
    userId: number,
    prisma: Prisma.TransactionClient,
  ): Promise<
    WeekPlanWithDetails & {
      autoPrepsCreated?: {
        recipeId: number;
        title: string;
        servings: number;
      }[];
    }
  > {
    const plannedDate = weekPlanDay(data.plannedDate);

    // --- Manual entry (no recipe or ingredient required) ---
    if (data.manualTitle?.trim() && !data.recipeId && !data.ingredientId) {
      const plan = await prisma.weekPlan.create({
        data: {
          plannedDate,
          servings: 1,
          type: "meal",
          consumed: data.consumed ?? true,
          userId,
          manualTitle: data.manualTitle.trim(),
          manualCalories: data.manualCalories ?? null,
          manualProtein: data.manualProtein ?? null,
          manualCarbs: data.manualCarbs ?? null,
          manualFat: data.manualFat ?? null,
          manualFiber: data.manualFiber ?? null,
          manualNotes: data.manualNotes?.trim() || null,
          mealTime: data.mealTime || null,
        },
        include: this.weekPlanInclude,
      });
      return this.mapWeekPlanWithDetails(plan);
    }

    // --- Ingredient-only entry (no recipe) ---
    if (data.ingredientId && !data.recipeId) {
      const ingredient = await prisma.ingredient.findFirst({
        where: { id: data.ingredientId, ...visibleIngredientWhere(userId) },
      });
      if (!ingredient) {
        throw { httpCode: 404, message: "Ingrediente no encontrado" };
      }

      const plan = await prisma.weekPlan.create({
        data: {
          plannedDate,
          servings: 1,
          type: "meal",
          userId,
          ingredientId: data.ingredientId,
          ingredientQty: data.ingredientQty ?? 1,
          ingredientUnit: data.ingredientUnit ?? ingredient.unit,
          consumed: data.consumed ?? false,
          mealTime: data.mealTime || null,
        },
        include: this.weekPlanInclude,
      });

      return this.mapWeekPlanWithDetails(plan);
    }

    if (!data.recipeId) {
      throw new Error("Debe especificar recipeId o ingredientId");
    }

    const recipe = await prisma.recipe.findFirst({
      where: {
        id: data.recipeId,
        OR: [{ userId }, { isPublic: true }],
      },
      include: {
        components: {
          include: {
            options: {
              include: {
                recipe: true,
              },
            },
          },
        },
      },
    });

    if (!recipe) {
      throw { httpCode: 404, message: "Receta no encontrada" };
    }

    if (data.selections?.length) {
      await this.validatePlanSelections(
        recipe.id, data.selections, recipe.components.flatMap((component) => component.options), prisma,
      );
    }

    const requestedServings = data.servings || recipe.servings;
    const planType = data.type || "meal";
    const recipeSnapshot = await this.getRecipeSnapshot(data.recipeId, prisma);

    const plan = await prisma.weekPlan.create({
      data: {
        plannedDate,
        servings: requestedServings,
        type: planType,
        userId,
        recipeId: data.recipeId,
        recipeSnapshot: recipeSnapshot as any,
        consumed: data.consumed ?? false,
        mealTime: data.mealTime || null,
        ...(data.selections &&
          data.selections.length > 0 && {
            selections: {
              create: data.selections.map((optionId) => ({
                optionId,
              })),
            },
          }),
      },
      include: this.weekPlanInclude,
    });

    const result = this.mapWeekPlanWithDetails(plan);
    const autoPrepsCreated: {
      recipeId: number;
      title: string;
      servings: number;
    }[] = [];

    // If adding as meal, check if we have enough of this recipe and sub-recipes
    if (planType === "meal" && !data.consumed) {
      const selections = data.selections || [];
      let prepCount = 0;
      const reservePreps = (count: number) => {
        prepCount += count;
        if (!Number.isSafeInteger(prepCount) || prepCount > 100) {
          throw { httpCode: 400, message: "La entrada requiere demasiadas preparaciones automáticas" };
        }
      };

      // Get all recipes the user has at home
      const homeRecipes = await prisma.homeItem.findMany({
        where: { userId, recipeId: { not: null } },
      });
      const homeRecipeServings = new Map<number, number>();
      for (const item of homeRecipes) {
        if (item.recipeId) {
          const current = homeRecipeServings.get(item.recipeId) || 0;
          homeRecipeServings.set(item.recipeId, current + item.quantity);
        }
      }

      // Get all planned meals that will consume recipes BEFORE or ON this date (not yet consumed)
      // EXCLUDE the meal we just added - we'll account for it when checking if we need preps
      const plannedMeals = await prisma.weekPlan.findMany({
        where: {
          userId,
          type: "meal",
          consumed: false,
          plannedDate: { lte: plannedDate },
          id: { not: plan.id },
        },
        include: {
          recipe: {
            include: {
              components: {
                include: {
                  options: { include: { recipe: true } },
                },
              },
            },
          },
          selections: true,
        },
      });

      // Get all planned preps that will produce recipes BEFORE this date (already cooked)
      const plannedPreps = await prisma.weekPlan.findMany({
        where: {
          userId,
          type: "prep",
          cooked: true,
          plannedDate: { lt: plannedDate },
        },
      });

      // Calculate net available servings per recipe
      // Start with what's at home + what will be produced by cooked preps
      const availableServings = new Map<number, number>(homeRecipeServings);

      // Add servings from cooked preps (they added to home inventory)
      // Actually, cooked preps already added to homeRecipes, so skip this

      // Subtract servings of SUB-RECIPES that will be consumed by planned meals before/on this date
      for (const meal of plannedMeals) {
        if (!meal.recipe) continue;

        const mealRatio = meal.servings / meal.recipe.servings;

        for (const comp of meal.recipe.components || []) {
          const mealSelections = meal.selections || [];
          let selectedOption;

          if (mealSelections.length > 0) {
            const selectedSel = mealSelections.find((s: any) =>
              comp.options.some((o: any) => o.id === s.optionId),
            );
            if (selectedSel) {
              selectedOption = comp.options.find(
                (o: any) => o.id === selectedSel.optionId,
              );
            } else if (comp.isOptional) {
              continue;
            } else {
              selectedOption =
                comp.options.find((o: any) => o.isDefault) || comp.options[0];
            }
          } else {
            selectedOption =
              comp.options.find((o: any) => o.isDefault) || comp.options[0];
            if (comp.isOptional && !comp.defaultEnabled) continue;
          }

          if (selectedOption?.recipe) {
            const subRecipeId = selectedOption.recipe.id;
            // Default to 1 serving of sub-recipe per serving of main recipe
            const usedServings =
              (selectedOption.recipeServings || 1) * mealRatio;
            const current = availableServings.get(subRecipeId) || 0;
            availableServings.set(subRecipeId, current - usedServings);
          }
        }
      }

      // Get pending preps (not cooked) that will add servings
      const pendingPreps = await prisma.weekPlan.findMany({
        where: {
          userId,
          type: "prep",
          cooked: false,
          plannedDate: { lte: plannedDate },
        },
      });

      for (const prep of pendingPreps) {
        if (prep.recipeId) {
          const current = availableServings.get(prep.recipeId) || 0;
          availableServings.set(prep.recipeId, current + prep.servings);
        }
      }

      const ratio = requestedServings / recipe.servings;

      // Check if the MAIN recipe needs a prep (not enough prepared at home)
      const mainRecipeAvailable = availableServings.get(data.recipeId!) || 0;
      if (mainRecipeAvailable < requestedServings) {
        const shortage = requestedServings - Math.max(0, mainRecipeAvailable);
        const batchesNeeded = Math.ceil(shortage / recipe.servings);
        reservePreps(batchesNeeded);

        for (let i = 0; i < batchesNeeded; i++) {
          await prisma.weekPlan.create({
            data: {
              plannedDate,
              servings: recipe.servings,
              type: "prep",
              userId,
              recipeId: data.recipeId!,
              recipeSnapshot: recipeSnapshot as any,
            },
          });
        }

        autoPrepsCreated.push({
          recipeId: data.recipeId!,
          title: recipe.title,
          servings: recipe.servings * batchesNeeded,
        });

        availableServings.set(
          data.recipeId!,
          (mainRecipeAvailable || 0) +
            recipe.servings * batchesNeeded -
            requestedServings,
        );
      }

      // Check SUB-RECIPES in components
      for (const comp of recipe.components || []) {
        // Find the selected option for this component
        let selectedOption;

        if (selections.length > 0) {
          const selectedOptId = selections.find((optId) =>
            comp.options.some((o: any) => o.id === optId),
          );
          if (selectedOptId) {
            selectedOption = comp.options.find(
              (o: any) => o.id === selectedOptId,
            );
          } else if (comp.isOptional) {
            continue;
          } else {
            selectedOption =
              comp.options.find((o: any) => o.isDefault) || comp.options[0];
          }
        } else {
          selectedOption =
            comp.options.find((o: any) => o.isDefault) || comp.options[0];
          if (comp.isOptional && !comp.defaultEnabled) continue;
        }

        if (!selectedOption) continue;

        // If the selected option is a recipe, check if user has enough (considering future consumption)
        if (selectedOption.recipe) {
          const subRecipe = selectedOption.recipe;
          const subRecipeServings = subRecipe.servings || 1;
          // recipeServings = how many servings of the sub-recipe are used PER serving of the main recipe
          // Default to 1 if not specified (1 serving of sub-recipe per serving of main recipe)
          const usedServingsPerServing = selectedOption.recipeServings || 1;
          const neededServings = usedServingsPerServing * ratio;

          // Get available servings (already accounts for planned consumption)
          const available = availableServings.get(subRecipe.id) || 0;

          if (available < neededServings) {
            // Calculate how many servings we're short
            const shortage = neededServings - Math.max(0, available);

            // Calculate how many batches we need (each batch produces subRecipeServings)
            const batchesNeeded = Math.ceil(shortage / subRecipeServings);
            reservePreps(batchesNeeded);

            // Create multiple preps if needed
            for (let i = 0; i < batchesNeeded; i++) {
              await prisma.weekPlan.create({
                data: {
                  plannedDate,
                  servings: subRecipeServings,
                  type: "prep",
                  userId,
                  recipeId: subRecipe.id,
                  recipeSnapshot: (await this.getRecipeSnapshot(subRecipe.id, prisma)) as any,
                },
              });
            }

            autoPrepsCreated.push({
              recipeId: subRecipe.id,
              title: subRecipe.title,
              servings: subRecipeServings * batchesNeeded,
            });

            // Update available servings for next iterations
            availableServings.set(
              subRecipe.id,
              (available || 0) +
                subRecipeServings * batchesNeeded -
                neededServings,
            );
          }
        }
      }
    }

    // Add ingredients to shopping list
    await this.addIngredientsToShoppingList(plan.id, userId, prisma);

    if (autoPrepsCreated.length > 0) {
      // Also add ingredients for auto-created preps
      const newPreps = await prisma.weekPlan.findMany({
        where: {
          userId,
          plannedDate,
          type: "prep",
          recipeId: { in: autoPrepsCreated.map((p) => p.recipeId) },
        },
      });
      for (const prep of newPreps) {
        await this.addIngredientsToShoppingList(prep.id, userId, prisma);
      }

      // Check alerts for planned recipe
      if (data.recipeId && planType === "meal") {
        const homeItems = await prisma.homeItem.findMany({
          where: { userId, recipeId: data.recipeId },
        });
        const totalStock = homeItems.reduce(
          (sum, item) => sum + item.quantity,
          0,
        );
        await alertService.checkAndCreateAlerts({
          userId,
          recipeId: data.recipeId,
          triggerType: "PLANNING",
          beforeQty: totalStock,
          afterQty: Math.max(0, totalStock - requestedServings),
        }, prisma);
      }

      return { ...result, autoPrepsCreated };
    }

    // Check alerts for planned recipe
    if (data.recipeId && planType === "meal") {
      const homeItems = await prisma.homeItem.findMany({
        where: { userId, recipeId: data.recipeId },
      });
      const totalStock = homeItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
      await alertService.checkAndCreateAlerts({
        userId,
        recipeId: data.recipeId,
        triggerType: "PLANNING",
        beforeQty: totalStock,
        afterQty: Math.max(0, totalStock - requestedServings),
      }, prisma);
    }

    return result;
  }

  private async validatePlanSelections(
    recipeId: number,
    selections: number[],
    options: { id: number; recipeId: number | null }[],
    prisma: Prisma.TransactionClient,
  ) {
    const remaining = new Set(selections);
    const visited = new Set([recipeId]);
    while (options.length && remaining.size) {
      const nested = new Set<number>();
      for (const option of options) {
        remaining.delete(option.id);
        if (option.recipeId !== null && !visited.has(option.recipeId)) nested.add(option.recipeId);
      }
      if (!remaining.size || !nested.size) break;
      for (const id of nested) visited.add(id);
      options = await prisma.recipeComponentOption.findMany({
        where: { component: { recipeId: { in: [...nested] } } },
        select: { id: true, recipeId: true },
      });
    }
    if (remaining.size) {
      throw { httpCode: 400, message: "Las opciones deben pertenecer a la receta o a sus subrecetas" };
    }
  }

  async importWeekPlan(entries: unknown[], userId: number, key?: string) {
    if (entries.length < 1 || entries.length > 200) {
      throw { httpCode: 400, message: "La importación admite entre 1 y 200 entradas" };
    }
    return this.writeWeekPlan(
      userId, "import", key, entries,
      (tx) => this.importWeekPlanEntries(entries, userId, tx),
      (result) => result.entries.map((entry) => entry.id),
      (saved) => ({ importedCount: saved.length, entries: saved }),
    );
  }

  private async importWeekPlanEntries(entries: unknown[], userId: number, prisma: Prisma.TransactionClient) {

    const normalized: CreateWeekPlanDto[] = [];
    const errors: { index: number; message: string }[] = [];

    for (let index = 0; index < entries.length; index += 1) {
      const raw = entries[index] as any;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push({ index, message: "La entrada debe ser un objeto" });
        continue;
      }
      const kind = String(raw.kind || raw.type || "manual").toLowerCase();
      const plannedDate = String(raw.date || raw.plannedDate || "");
      if (!isCalendarDay(plannedDate)) {
        errors.push({ index, message: "date debe tener formato YYYY-MM-DD" });
        continue;
      }
      const suppliedTime = String(("time" in raw ? raw.time : raw.mealTime) ?? "");
      if (suppliedTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(suppliedTime)) {
        errors.push({ index, message: "time debe tener formato HH:mm" });
        continue;
      }
      const common = {
        plannedDate,
        mealTime: suppliedTime || null,
        consumed: raw.consumed !== false,
      };
      if (raw.consumed != null && typeof raw.consumed !== "boolean") {
        errors.push({ index, message: "consumed debe ser booleano" });
        continue;
      }

      if (kind === "manual") {
        const titleValue = raw.title ?? raw.manualTitle;
        const title = typeof titleValue === "string" ? titleValue.trim() : "";
        const notes = raw.notes ?? raw.manualNotes;
        if (notes != null && typeof notes !== "string") {
          errors.push({ index, message: "notes debe ser texto o null" });
          continue;
        }
        if (!title) errors.push({ index, message: "Las comidas manuales necesitan title" });
        else normalized.push({
          ...common,
          manualTitle: title,
          manualCalories: this.optionalNonNegative(raw.calories ?? raw.manualCalories, index, "calories", errors),
          manualProtein: this.optionalNonNegative(raw.protein ?? raw.manualProtein, index, "protein", errors),
          manualCarbs: this.optionalNonNegative(raw.carbs ?? raw.manualCarbs, index, "carbs", errors),
          manualFat: this.optionalNonNegative(raw.fat ?? raw.manualFat, index, "fat", errors),
          manualFiber: this.optionalNonNegative(raw.fiber ?? raw.manualFiber, index, "fiber", errors),
          manualNotes: notes ?? undefined,
        });
        continue;
      }

      if (kind === "recipe") {
        if (raw.recipeId != null && !this.validImportedId(raw.recipeId)) {
          errors.push({ index, message: "recipeId no válido" });
          continue;
        }
        const servings = raw.servings == null || raw.servings === "" ? undefined : Number(raw.servings);
        if (servings !== undefined && (!Number.isFinite(servings) || servings <= 0 ||
            (typeof raw.servings !== "number" && typeof raw.servings !== "string"))) {
          errors.push({ index, message: "servings debe ser mayor que 0" });
          continue;
        }
        const recipe = raw.recipeId
          ? await prisma.recipe.findFirst({ where: { id: Number(raw.recipeId), OR: [{ userId }, { isPublic: true }] } })
          : await prisma.recipe.findFirst({
              where: { title: { equals: String(raw.recipeTitle || raw.title || ""), mode: "insensitive" }, OR: [{ userId }, { isPublic: true }] },
            });
        if (!recipe) errors.push({ index, message: `Receta no encontrada: ${raw.recipeTitle || raw.title || raw.recipeId}` });
        else normalized.push({ ...common, recipeId: recipe.id, servings: servings ?? recipe.servings, type: "meal" });
        continue;
      }

      if (kind === "ingredient") {
        if (raw.ingredientId != null && !this.validImportedId(raw.ingredientId)) {
          errors.push({ index, message: "ingredientId no válido" });
          continue;
        }
        const ingredient = raw.ingredientId
          ? await prisma.ingredient.findFirst({ where: { id: Number(raw.ingredientId), ...visibleIngredientWhere(userId) } })
          : await prisma.ingredient.findFirst({
              where: { name: { equals: String(raw.ingredientName || raw.name || ""), mode: "insensitive" }, ...visibleIngredientWhere(userId) },
            });
        if (!ingredient) errors.push({ index, message: `Ingrediente no encontrado: ${raw.ingredientName || raw.name || raw.ingredientId}` });
        else {
          const amount = raw.quantity ?? raw.ingredientQty;
          const quantity = Number(amount);
          if ((typeof amount !== "number" && typeof amount !== "string") || !Number.isFinite(quantity) || quantity <= 0) {
            errors.push({ index, message: "quantity debe ser mayor que 0" });
          } else if (raw.unit != null && typeof raw.unit !== "string") {
            errors.push({ index, message: "unit debe ser texto" });
          } else {
            normalized.push({ ...common, ingredientId: ingredient.id, ingredientQty: quantity, ingredientUnit: raw.unit?.trim() || ingredient.unit });
          }
        }
        continue;
      }
      errors.push({ index, message: `kind no válido: ${kind}` });
    }

    if (errors.length > 0) {
      const detail = errors
        .slice(0, 5)
        .map((error) => `fila ${error.index + 1}: ${error.message}`)
        .join("; ");
      throw { httpCode: 400, message: `Hay errores en el JSON: ${detail}`, errors };
    }

    const created = [];
    for (const entry of normalized) created.push(await this.createWeekPlanEntry(entry, userId, prisma));
    return { importedCount: created.length, entries: created };
  }

  private optionalNonNegative(value: unknown, index: number, field: string, errors: { index: number; message: string }[]) {
    if (value === undefined || value === null || value === "") return undefined;
    const number = Number(value);
    if ((typeof value !== "number" && typeof value !== "string") || !Number.isFinite(number) || number < 0) {
      errors.push({ index, message: `${field} debe ser un número mayor o igual que 0` });
      return undefined;
    }
    return number;
  }

  private validImportedId(value: unknown): boolean {
    if (typeof value !== "number" && typeof value !== "string") return false;
    const id = Number(value);
    return Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
  }

  private async addIngredientsToShoppingList(
    weekPlanId: number,
    userId: number,
    prisma: Prisma.TransactionClient,
  ) {
    const plan = await prisma.weekPlan.findUnique({
      where: { id: weekPlanId },
      include: this.weekPlanInclude,
    });

    if (!plan || !plan.recipe) return;


    const ratio = plan.servings / plan.recipe.servings;
    const ingredientMap = new Map<number, { quantity: number; unit: string }>();

    // Collect direct ingredients
    // La cantidad en la receta siempre es CRUDA
    for (const ri of plan.recipe.ingredients || []) {
      // La cantidad en la receta ya es cruda, no necesitamos convertir
      const rawQuantity = ri.quantity * ratio;
      const unit = ri.unit || ri.ingredient.unit;

      const existing = ingredientMap.get(ri.ingredient.id);
      if (existing) {
        existing.quantity += rawQuantity;
      } else {
        ingredientMap.set(ri.ingredient.id, { quantity: rawQuantity, unit });
      }
    }

    // Collect component ingredients
    const selections = plan.selections || [];
    for (const comp of plan.recipe.components || []) {
      let selectedOption;

      if (selections.length > 0) {
        const selectedSel = selections.find((s: any) =>
          comp.options.some((o: any) => o.id === s.optionId),
        );
        if (selectedSel) {
          selectedOption = comp.options.find(
            (o: any) => o.id === selectedSel.optionId,
          );
        } else if (comp.isOptional) {
          continue;
        } else {
          selectedOption =
            comp.options.find((o: any) => o.isDefault) || comp.options[0];
        }
      } else {
        selectedOption =
          comp.options.find((o: any) => o.isDefault) || comp.options[0];
        if (comp.isOptional && !comp.defaultEnabled) continue;
      }

      if (!selectedOption) continue;

      if (selectedOption.ingredient) {
        const ing = selectedOption.ingredient;
        // La cantidad en la receta ya es cruda
        const rawQuantity = (selectedOption.quantity || 100) * ratio;
        const unit = selectedOption.unit || ing.unit;

        const existing = ingredientMap.get(ing.id);
        if (existing) {
          existing.quantity += rawQuantity;
        } else {
          ingredientMap.set(ing.id, { quantity: rawQuantity, unit });
        }
      }
      // Note: sub-recipes handled by their own prep plans
    }

    // Get what user already has at home (considering weight factor for cooked items)
    const homeItems = await prisma.homeItem.findMany({
      where: { userId, ingredientId: { not: null } },
      include: {
        variant: true,
      },
    });
    const homeQuantities = new Map<number, number>();
    for (const item of homeItems) {
      if (item.ingredientId) {
        // Convert to "raw equivalent" using the weight factor
        // If item has a variant with weightFactor > 1, it means the item is cooked
        // and we need to convert back to raw quantity for comparison
        const weightFactor = (item as any).variant?.weightFactor || 1;
        const rawEquivalent = item.quantity / weightFactor;

        const current = homeQuantities.get(item.ingredientId) || 0;
        homeQuantities.set(item.ingredientId, current + rawEquivalent);
      }
    }

    // Add to shopping list only what's needed
    for (const [ingredientId, { quantity, unit }] of ingredientMap) {
      const atHome = homeQuantities.get(ingredientId) || 0;
      const toBuy = Math.max(0, quantity - atHome);

      if (toBuy > 0) {
        // Check if already exists for this weekPlan
        const existing = await prisma.shoppingItem.findFirst({
          where: { userId, ingredientId, weekPlanId },
        });

        if (existing) {
          await prisma.shoppingItem.update({
            where: { id: existing.id },
            data: { quantity: toBuy, unit },
          });
        } else {
          await prisma.shoppingItem.create({
            data: {
              userId,
              ingredientId,
              weekPlanId,
              quantity: toBuy,
              unit,
            },
          });
        }
      }

      // Update home quantities for next ingredients
      homeQuantities.set(ingredientId, Math.max(0, atHome - quantity));
    }
  }

  async removeFromWeekPlan(id: number, userId: number): Promise<boolean> {
    const result = await prisma.weekPlan.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }

  async getWeekPlanEntry(id: number, userId: number): Promise<WeekPlanWithDetails | null> {
    const plan = await prisma.weekPlan.findFirst({ where: { id, userId }, include: this.weekPlanInclude });
    return plan ? this.mapWeekPlanWithDetails(plan) : null;
  }

  async updateManualPlan(id: number, userId: number, version: number, changes: ManualWeekPlanPatch) {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.weekPlan.updateMany({
        where: { id, userId, version, recipeId: null, ingredientId: null, manualTitle: { not: null } },
        data: changes,
      });
      const current = await tx.weekPlan.findFirst({
        where: { id, userId },
        include: this.weekPlanInclude,
      });
      if (!current) throw { httpCode: 404, message: "Plan no encontrado" };
      if (count) return this.mapWeekPlanWithDetails(current);
      if (current.recipeId !== null || current.ingredientId !== null || current.manualTitle === null) {
        throw { httpCode: 409, message: "La entrada no es manual" };
      }
      throw { httpCode: 409, message: "La entrada cambió; vuelve a consultarla antes de editar" };
    });
  }

  async updatePlanDate(
    id: number,
    newDate: Date,
    userId: number,
  ): Promise<WeekPlanWithDetails | null> {
    try {
      const updatedPlan = await prisma.weekPlan.update({
        where: { id, userId },
        data: { plannedDate: newDate },
        include: this.weekPlanInclude,
      });
      return this.mapWeekPlanWithDetails(updatedPlan);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return null;
      throw error;
    }
  }

  async generateShoppingList(
    userId: number,
    startDate?: Date,
    endDate?: Date,
  ): Promise<ShoppingItem[]> {
    const sharing = await this.getSharingContext(userId);
    const dislikedIngredientIds = new Set(
      (
        await prisma.ingredientDislike.findMany({
          where: { userId },
          select: { ingredientId: true },
        })
      ).map((entry) => entry.ingredientId),
    );
    const planUserIds = sharing.shareShopping
      ? sharing.memberUserIds
      : [userId];
    const homeWhere =
      sharing.shareHome && sharing.householdId
        ? { householdId: sharing.householdId, ingredientId: { not: null } }
        : { userId, ingredientId: { not: null } };

    // Si no se pasan fechas, mostrar todo desde hoy en adelante (sin lÃ­mite)
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dateFilter =
      startDate && endDate ? { gte: startDate, lte: endDate } : { gte: today };

    // Los ingredientes se necesitan para los PREP pendientes (preparaciones sin cocinar)
    // Los MEAL consumen recetas ya preparadas del inventario, no ingredientes directos
    const preps = await prisma.weekPlan.findMany({
      where: {
        userId: { in: planUserIds },
        plannedDate: dateFilter,
        type: "prep",
        cooked: false,
      },
      include: this.weekPlanInclude,
    });

    // TambiÃ©n incluir meals que NO tienen receta preparada en casa
    const meals = await prisma.weekPlan.findMany({
      where: {
        userId: { in: planUserIds },
        plannedDate: dateFilter,
        type: "meal",
        cooked: false,
      },
      include: this.weekPlanInclude,
    });

    // Obtener recetas preparadas en casa para saber cuÃ¡les meals no necesitan ingredientes
    const homeRecipes = await prisma.homeItem.findMany({
      where:
        sharing.shareHome && sharing.householdId
          ? { householdId: sharing.householdId, recipeId: { not: null } }
          : { userId, recipeId: { not: null } },
    });
    const homeRecipeServings = new Map<number, number>();
    for (const item of homeRecipes) {
      if (item.recipeId) {
        const current = homeRecipeServings.get(item.recipeId) || 0;
        homeRecipeServings.set(item.recipeId, current + item.quantity);
      }
    }

    // Calcular servings de meals por receta
    const mealServingsByRecipe = new Map<number, number>();
    for (const meal of meals) {
      if (meal.recipeId) {
        const current = mealServingsByRecipe.get(meal.recipeId) || 0;
        mealServingsByRecipe.set(meal.recipeId, current + meal.servings);
      }
    }

    // Los meals que necesitan mÃ¡s raciones de las que hay preparadas, necesitan ingredientes
    // para las raciones faltantes (si no hay un prep que las cubra)
    const mealsNeedingIngredients: typeof meals = [];
    for (const meal of meals) {
      if (!meal.recipeId) continue;
      const homeServings = homeRecipeServings.get(meal.recipeId) || 0;
      const totalMealServings = mealServingsByRecipe.get(meal.recipeId) || 0;

      // Si no hay suficientes raciones preparadas y no hay prep pendiente para esta receta
      const hasPrep = preps.some((p) => p.recipeId === meal.recipeId);
      if (homeServings < totalMealServings && !hasPrep) {
        // Calcular solo las raciones faltantes
        const shortfall = totalMealServings - homeServings;
        if (shortfall > 0) {
          mealsNeedingIngredients.push({
            ...meal,
            servings: shortfall, // Solo calcular ingredientes para las raciones faltantes
          } as typeof meal);
        }
      }
    }

    // AÃ±adir tambiÃ©n entradas directas de ingrediente (sin receta)
    const ingredientOnlyPlans = meals.filter(
      (m) => !!m.ingredientId && !m.recipeId,
    );

    // Combinar preps pendientes + meals que necesitan ingredientes + ingredientes directos
    const plans = [
      ...preps,
      ...mealsNeedingIngredients,
      ...ingredientOnlyPlans,
    ];

    // Calcular ingredientes necesarios EN EQUIVALENTE CRUDO (raw equivalent)
    // Esto permite comparar correctamente con el inventario
    const ingredientNeeds = new Map<
      number,
      { rawEquivalent: number; name: string; ingredientData: any }
    >();

    for (const plan of plans) {
      // Plan de ingrediente directo (sin receta)
      if (plan.ingredientId && !plan.recipeId && plan.ingredient) {
        const usedUnit = plan.ingredientUnit || plan.ingredient.unit;
        const quantity = plan.ingredientQty || 0;
        const rawEquivalent = this.convertToBaseUnit(
          quantity,
          usedUnit,
          plan.ingredient,
        );

        const existing = ingredientNeeds.get(plan.ingredientId);
        if (existing) {
          existing.rawEquivalent += rawEquivalent;
        } else {
          ingredientNeeds.set(plan.ingredientId, {
            rawEquivalent,
            name: plan.ingredient.name,
            ingredientData: plan.ingredient,
          });
        }
        continue;
      }

      if (!plan.recipe) continue;
      const ratio = plan.servings / plan.recipe.servings;

      // Ingredientes directos
      for (const ri of plan.recipe.ingredients || []) {
        // 1. Convertir a unidad base (gramos)
        const usedUnit = ri.unit || ri.ingredient.unit;
        const quantityInGrams = this.convertToBaseUnit(
          ri.quantity * ratio,
          usedUnit,
          ri.ingredient,
        );

        // 2. Obtener el weightFactor del estado del ingrediente en la receta
        // Usar 'variant' (estado especificado en receta) - si estÃ¡ "Cocinado" (wf=3), 100g cocinado = 33g crudo
        const variantWeightFactor = (ri as any).variant?.weightFactor || 1;
        const rawEquivalent = quantityInGrams / variantWeightFactor;

        console.log(
          `[SHOPPING] ${ri.ingredient.name}: qty=${ri.quantity}, ratio=${ratio}, inGrams=${quantityInGrams}, variant=${(ri as any).variant?.name}, wf=${variantWeightFactor}, rawEq=${rawEquivalent}`,
        );

        const existing = ingredientNeeds.get(ri.ingredient.id);
        if (existing) {
          existing.rawEquivalent += rawEquivalent;
        } else {
          ingredientNeeds.set(ri.ingredient.id, {
            rawEquivalent,
            name: ri.ingredient.name,
            ingredientData: ri.ingredient,
          });
        }
      }

      // Componentes
      const selections = plan.selections || [];
      for (const comp of plan.recipe.components || []) {
        let selectedOption;
        if (selections.length > 0) {
          const sel = selections.find((s: any) =>
            comp.options.some((o: any) => o.id === s.optionId),
          );
          if (sel) {
            selectedOption = comp.options.find(
              (o: any) => o.id === sel.optionId,
            );
          } else if (comp.isOptional) {
            continue;
          } else {
            selectedOption =
              comp.options.find((o: any) => o.isDefault) || comp.options[0];
          }
        } else {
          selectedOption =
            comp.options.find((o: any) => o.isDefault) || comp.options[0];
          if (comp.isOptional && !comp.defaultEnabled) continue;
        }

        if (selectedOption?.ingredient) {
          const usedUnit =
            selectedOption.unit || selectedOption.ingredient.unit;
          const quantityInGrams = this.convertToBaseUnit(
            (selectedOption.quantity || 100) * ratio,
            usedUnit,
            selectedOption.ingredient,
          );

          // Obtener weightFactor del estado de la opciÃ³n
          const variantWeightFactor =
            (selectedOption as any).variant?.weightFactor || 1;
          const rawEquivalent = quantityInGrams / variantWeightFactor;

          const existing = ingredientNeeds.get(selectedOption.ingredient.id);
          if (existing) {
            existing.rawEquivalent += rawEquivalent;
          } else {
            ingredientNeeds.set(selectedOption.ingredient.id, {
              rawEquivalent,
              name: selectedOption.ingredient.name,
              ingredientData: selectedOption.ingredient,
            });
          }
        }
      }
    }

    // Las peticiones manuales se mantienen separadas de las necesidades de recetas:
    // si el usuario añade algo expresamente al carrito, el stock de casa no debe anularlo.
    const earlyManualItems = await prisma.shoppingItem.findMany({
      where: {
        ...(sharing.shareShopping && sharing.householdId
          ? { householdId: sharing.householdId }
          : { userId }),
        weekPlanId: null,
        purchased: false,
        ingredientId: { not: null },
      },
      include: { ingredient: { include: { conversions: true } } },
    });

    // Cargar overrides de conversión para items manuales (pueden usar unidades como 'kilo', 'botella', etc.)
    const earlyManualIngIds = earlyManualItems
      .filter((i) => i.ingredientId !== null)
      .map((i) => i.ingredientId as number);
    const earlyManualConvOverrideMap = new Map<
      number,
      { unitName: string; gramsPerUnit: number }[]
    >();
    if (earlyManualIngIds.length > 0) {
      const earlyManualConvOverrides =
        await prisma.ingredientConversionUserOverride.findMany({
          where: { userId, ingredientId: { in: earlyManualIngIds } },
        });
      for (const co of earlyManualConvOverrides) {
        if (!earlyManualConvOverrideMap.has(co.ingredientId))
          earlyManualConvOverrideMap.set(co.ingredientId, []);
        earlyManualConvOverrideMap
          .get(co.ingredientId)!
          .push({ unitName: co.unitName, gramsPerUnit: co.gramsPerUnit });
      }
    }

    const manualNeeds = new Map<number, number>();
    for (const item of earlyManualItems) {
      if (!item.ingredientId || !item.ingredient) continue;
      const globalConversions = (item.ingredient as any).conversions || [];
      const globalUnitNames = new Set(
        globalConversions.map((c: any) => c.unitName.toLowerCase()),
      );
      const extraConversions = (
        earlyManualConvOverrideMap.get(item.ingredientId) ?? []
      ).filter((co) => !globalUnitNames.has(co.unitName.toLowerCase()));
      const mergedIngredient = {
        ...item.ingredient,
        conversions: [...globalConversions, ...extraConversions],
      };
      const quantityInBase = this.convertToBaseUnit(
        item.quantity,
        item.unit,
        mergedIngredient,
      );
      manualNeeds.set(
        item.ingredientId,
        (manualNeeds.get(item.ingredientId) || 0) + quantityInBase,
      );
      const existing = ingredientNeeds.get(item.ingredientId);
      if (!existing) {
        ingredientNeeds.set(item.ingredientId, {
          rawEquivalent: 0,
          name: item.ingredient.name,
          ingredientData: mergedIngredient,
        });
      }
    }

    // Aplicar overrides del usuario a preferredUnit y conversiones (se guardan en tablas de override, no en Ingredient)
    const ingredientIds = Array.from(ingredientNeeds.keys());
    if (ingredientIds.length > 0) {
      const [ingredientOverrides, conversionOverrides] = await Promise.all([
        prisma.ingredientUserOverride.findMany({
          where: { userId, ingredientId: { in: ingredientIds } },
        }),
        prisma.ingredientConversionUserOverride.findMany({
          where: { userId, ingredientId: { in: ingredientIds } },
        }),
      ]);

      const overrideMap = new Map(
        ingredientOverrides.map((o) => [o.ingredientId, o]),
      );
      const convOverrideMap = new Map<number, typeof conversionOverrides>();
      for (const co of conversionOverrides) {
        if (!convOverrideMap.has(co.ingredientId))
          convOverrideMap.set(co.ingredientId, []);
        convOverrideMap.get(co.ingredientId)!.push(co);
      }

      for (const need of ingredientNeeds.values()) {
        const override = overrideMap.get(need.ingredientData.id);
        const convOverrides = convOverrideMap.get(need.ingredientData.id) ?? [];

        if (
          override &&
          override.preferredUnit !== null &&
          override.preferredUnit !== undefined
        ) {
          need.ingredientData = {
            ...need.ingredientData,
            preferredUnit: override.preferredUnit,
          };
        }

        if (convOverrides.length > 0) {
          const globalConversions = need.ingredientData.conversions ?? [];
          const globalUnitNames = new Set(
            globalConversions.map((c: any) => c.unitName.toLowerCase()),
          );
          const userConversions = convOverrides
            .filter((co) => !globalUnitNames.has(co.unitName.toLowerCase()))
            .map((co) => ({
              unitName: co.unitName,
              gramsPerUnit: co.gramsPerUnit,
            }));
          need.ingredientData = {
            ...need.ingredientData,
            conversions: [...globalConversions, ...userConversions],
          };
        }
      }
    }

    // Obtener inventario actual (convertido a equivalente crudo)
    const homeItems = await prisma.homeItem.findMany({
      where: homeWhere,
      include: {
        variant: true,
        ingredient: { include: { conversions: true } },
      },
    });

    // Cargar overrides de conversión del usuario para los home items
    // (las conversiones como "botella", "bolsa", etc. se guardan en IngredientConversionUserOverride)
    const homeIngredientIds = homeItems
      .filter((i) => i.ingredientId !== null)
      .map((i) => i.ingredientId as number);
    const homeConvOverrideMap = new Map<
      number,
      { unitName: string; gramsPerUnit: number }[]
    >();
    if (homeIngredientIds.length > 0) {
      const homeConvOverrides =
        await prisma.ingredientConversionUserOverride.findMany({
          where: { userId, ingredientId: { in: homeIngredientIds } },
        });
      for (const co of homeConvOverrides) {
        if (!homeConvOverrideMap.has(co.ingredientId))
          homeConvOverrideMap.set(co.ingredientId, []);
        homeConvOverrideMap
          .get(co.ingredientId)!
          .push({ unitName: co.unitName, gramsPerUnit: co.gramsPerUnit });
      }
    }

    const homeQuantities = new Map<number, number>();
    for (const item of homeItems) {
      if (item.ingredientId && item.ingredient) {
        const weightFactor = item.variant?.weightFactor || 1;

        // Combinar conversiones globales + overrides del usuario para convertir la unidad del home item
        const globalConversions = (item.ingredient as any).conversions || [];
        const globalUnitNames = new Set(
          globalConversions.map((c: any) => c.unitName.toLowerCase()),
        );
        const extraConversions = (
          homeConvOverrideMap.get(item.ingredientId) ?? []
        ).filter((co) => !globalUnitNames.has(co.unitName.toLowerCase()));
        const mergedIngredient = {
          ...item.ingredient,
          conversions: [...globalConversions, ...extraConversions],
        };

        // Convertir la cantidad del home item a unidad base (g o ml) antes de comparar
        // Ej: 0.5 "botella" (1 botella=1000ml) → 500ml, 1 "kilo" → 1000g
        const quantityInBase = this.convertToBaseUnit(
          item.quantity,
          item.unit,
          mergedIngredient,
        );
        // Dividir por weightFactor para obtener equivalente crudo
        // Ej: 300g cocinado (wf=2.5) = 120g crudo equivalente
        const rawEquivalent = quantityInBase / weightFactor;
        const current = homeQuantities.get(item.ingredientId) || 0;
        homeQuantities.set(item.ingredientId, current + rawEquivalent);
      }
    }

    // Calcular quÃ© comprar (en equivalente crudo - lo que realmente compras)
    const result: ShoppingItem[] = [];
    for (const [
      ingredientId,
      { rawEquivalent, name, ingredientData },
    ] of ingredientNeeds) {
      const atHomeRaw = homeQuantities.get(ingredientId) || 0;
      const manualRaw = manualNeeds.get(ingredientId) || 0;
      const recipeShortfallRaw = Math.max(0, rawEquivalent - atHomeRaw);
      const toBuyRaw = recipeShortfallRaw + manualRaw;
      const baseUnit = ingredientData.unit; // g o ml

      // Calcular cantidad en unidad preferida si existe
      let preferredUnit: string | null = null;
      let preferredQuantity: number | null = null;

      if (ingredientData.preferredUnit) {
        const conversions = ingredientData.conversions || [];
        const conversion = conversions.find(
          (c: any) =>
            c.unitName.toLowerCase() ===
            ingredientData.preferredUnit.toLowerCase(),
        );
        const preferredNormalized = ingredientData.preferredUnit.toLowerCase();
        const baseNormalized = baseUnit.toLowerCase();
        const standardFactor =
          (baseNormalized === "g" &&
            ["kg", "kilo", "kilogramo", "kilogram"].includes(
              preferredNormalized,
            )) ||
          (baseNormalized === "ml" &&
            ["l", "litro", "liter"].includes(preferredNormalized))
            ? 1000
            : preferredNormalized === baseNormalized
              ? 1
              : null;
        const preferredFactor = conversion?.gramsPerUnit || standardFactor;

        if (preferredFactor && preferredFactor > 0) {
          preferredUnit = ingredientData.preferredUnit;
          // Mantener la cantidad física exacta. El usuario puede decidir después si compra más.
          preferredQuantity =
            Math.round((toBuyRaw / preferredFactor) * 1000) / 1000;
        }
      }

      result.push({
        ingredientId,
        name,
        unit: baseUnit,
        totalQuantity: Math.round(rawEquivalent * 10) / 10,
        quantityAtHome:
          Math.round(Math.min(rawEquivalent, atHomeRaw) * 10) / 10,
        quantityToBuy: Math.round(toBuyRaw * 10) / 10,
        manualQuantity: Math.round(manualRaw * 10) / 10,
        preferredUnit,
        preferredQuantity,
        conversions: (ingredientData.conversions || []).map((c: any) => ({
          unitName: c.unitName,
          gramsPerUnit: c.gramsPerUnit,
        })),
      });
    }

    const resultList = result
      .filter((item) => item.totalQuantity > 0 || (item.manualQuantity ?? 0) > 0)
      .sort((a, b) => a.name.localeCompare(b.name));

    // Los items manuales se suman a lo que se desea comprar, no a lo que piden las recetas.
    // Los items manuales con productId (sin ingredientId) no aplican aquí.

    return resultList
      .map((item) => ({
        ...item,
        isDisliked: dislikedIngredientIds.has(item.ingredientId),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async addManualItems(
    items: { ingredientId: number; quantity: number; unit: string }[],
    userId: number,
  ): Promise<{ added: number; dislikedIngredientIds: number[] }> {
    const sharing = await this.getSharingContext(userId);
    const shoppingOwnerFilter =
      sharing.shareShopping && sharing.householdId
        ? { householdId: sharing.householdId }
        : { userId };
    let added = 0;
    const dislikedIngredientIds: number[] = [];

    for (const item of items) {
      const disliked = await prisma.ingredientDislike.findUnique({
        where: {
          userId_ingredientId: { userId, ingredientId: item.ingredientId },
        },
      });
      if (disliked) dislikedIngredientIds.push(item.ingredientId);
      const ingredient = await prisma.ingredient.findUnique({
        where: { id: item.ingredientId },
        include: { conversions: true },
      });
      if (!ingredient) throw new Error("Ingrediente no encontrado");

      const conversionOverrides =
        await prisma.ingredientConversionUserOverride.findMany({
          where: { userId, ingredientId: item.ingredientId },
        });
      const globalUnitNames = new Set(
        ingredient.conversions.map((conversion) =>
          conversion.unitName.toLowerCase(),
        ),
      );
      const ingredientWithConversions = {
        ...ingredient,
        conversions: [
          ...ingredient.conversions,
          ...conversionOverrides.filter(
            (conversion) =>
              !globalUnitNames.has(conversion.unitName.toLowerCase()),
          ),
        ],
      };
      const quantityInBase = this.convertToBaseUnit(
        item.quantity,
        item.unit,
        ingredientWithConversions,
      );

      const existing = await prisma.shoppingItem.findFirst({
        where: {
          ...shoppingOwnerFilter,
          ingredientId: item.ingredientId,
          weekPlanId: null,
          purchased: false,
        },
      });

      if (existing) {
        const existingQuantityInBase = this.convertToBaseUnit(
          existing.quantity,
          existing.unit,
          ingredientWithConversions,
        );
        await prisma.shoppingItem.update({
          where: { id: existing.id },
          data: {
            quantity: existingQuantityInBase + quantityInBase,
            unit: ingredient.unit,
          },
        });
      } else {
        await prisma.shoppingItem.create({
          data: {
            userId,
            ingredientId: item.ingredientId,
            quantity: quantityInBase,
            unit: ingredient.unit,
            ...(sharing.shareShopping && sharing.householdId
              ? { householdId: sharing.householdId }
              : {}),
          },
        });
      }
      added++;
    }

    return { added, dislikedIngredientIds };
  }

  async addProductItem(
    productId: number,
    quantity: number,
    unit: string,
    userId: number,
  ): Promise<{ added: number; isDisliked: boolean }> {
    const disliked = await prisma.productDislike.findUnique({
      where: { userId_productId: { userId, productId } },
    });
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw { httpCode: 404, message: "Producto no encontrado" };
    const sharing = await this.getSharingContext(userId);
    const shoppingOwnerFilter =
      sharing.shareShopping && sharing.householdId
        ? { householdId: sharing.householdId }
        : { userId };

    const existing = await prisma.shoppingItem.findFirst({
      where: {
        ...shoppingOwnerFilter,
        productId,
        weekPlanId: null,
        purchased: false,
      },
    });

    if (existing) {
      await prisma.shoppingItem.update({
        where: { id: existing.id },
        data: { quantity: existing.quantity + quantity },
      });
    } else {
      await prisma.shoppingItem.create({
        data: {
          userId,
          productId,
          quantity,
          unit,
          ...(sharing.shareShopping && sharing.householdId
            ? { householdId: sharing.householdId }
            : {}),
        },
      });
    }

    return { added: 1, isDisliked: Boolean(disliked) };
  }

  async getDislikes(userId: number) {
    const [ingredients, products] = await Promise.all([
      prisma.ingredientDislike.findMany({
        where: { userId },
        include: { ingredient: { select: { id: true, name: true, imageUrl: true } } },
        orderBy: { createdAt: "desc" },
      }),
      prisma.productDislike.findMany({
        where: { userId },
        include: { product: { select: { id: true, name: true, imageUrl: true } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    return [
      ...ingredients.map((entry) => ({
        type: "ingredient" as const,
        id: entry.ingredient.id,
        name: entry.ingredient.name,
        imageUrl: entry.ingredient.imageUrl,
        note: entry.note,
        createdAt: entry.createdAt,
      })),
      ...products.map((entry) => ({
        type: "product" as const,
        id: entry.product.id,
        name: entry.product.name,
        imageUrl: entry.product.imageUrl,
        note: entry.note,
        createdAt: entry.createdAt,
      })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async markIngredientDisliked(ingredientId: number, userId: number, note?: string) {
    const ingredient = await prisma.ingredient.findUnique({ where: { id: ingredientId } });
    if (!ingredient) throw { httpCode: 404, message: "Ingrediente no encontrado" };
    return prisma.ingredientDislike.upsert({
      where: { userId_ingredientId: { userId, ingredientId } },
      create: { userId, ingredientId, note: note?.trim() || null },
      update: { note: note?.trim() || null },
    });
  }

  async markProductDisliked(productId: number, userId: number, note?: string) {
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw { httpCode: 404, message: "Producto no encontrado" };
    return prisma.productDislike.upsert({
      where: { userId_productId: { userId, productId } },
      create: { userId, productId, note: note?.trim() || null },
      update: { note: note?.trim() || null },
    });
  }

  async removeDislike(
    type: "ingredient" | "product",
    id: number,
    userId: number,
  ) {
    const result =
      type === "ingredient"
        ? await prisma.ingredientDislike.deleteMany({
            where: { userId, ingredientId: id },
          })
        : await prisma.productDislike.deleteMany({
            where: { userId, productId: id },
          });
    return result.count > 0;
  }

  async deleteManualItem(
    ingredientId: number,
    userId: number,
  ): Promise<boolean> {
    const sharing = await this.getSharingContext(userId);
    const ownerFilter =
      sharing.shareShopping && sharing.householdId
        ? { householdId: sharing.householdId }
        : { userId };

    const deleted = await prisma.shoppingItem.deleteMany({
      where: {
        ...ownerFilter,
        ingredientId,
        weekPlanId: null,
      },
    });

    return deleted.count > 0;
  }

  // Convertir cantidad a unidad base (g o ml)
  private convertToBaseUnit(
    quantity: number,
    usedUnit: string,
    ingredient: any,
  ): number {
    const baseUnit = ingredient.unit.toLowerCase(); // 'g' o 'ml'
    const u = usedUnit.trim().toLowerCase();

    // Ya estÃ¡ en unidad base
    if (u === baseUnit || u === "g" || u === "ml") {
      return quantity;
    }

    // Conversiones estÃ¡ndar
    if (
      (baseUnit === "g" &&
        ["kg", "kilo", "kilogramo", "kilogram"].includes(u)) ||
      (baseUnit === "ml" && ["l", "litro", "liter"].includes(u))
    ) {
      return quantity * 1000;
    }

    // Buscar en conversiones del ingrediente
    const conversions = ingredient.conversions || [];
    const conversion = conversions.find(
      (c: any) => c.unitName.toLowerCase() === u,
    );
    if (conversion) {
      return quantity * conversion.gramsPerUnit;
    }

    // Si no hay conversiÃ³n, asumir que ya estÃ¡ en unidad base
    return quantity;
  }

  async markShoppingItemPurchased(
    ingredientId: number,
    userId: number,
  ): Promise<void> {
    const sharing = await this.getSharingContext(userId);
    await prisma.shoppingItem.updateMany({
      where: {
        ...(sharing.shareShopping && sharing.householdId
          ? { householdId: sharing.householdId }
          : { userId }),
        ingredientId,
        purchased: false,
      },
      data: { purchased: true },
    });
  }

  async clearPurchasedItems(userId: number): Promise<void> {
    const sharing = await this.getSharingContext(userId);
    await prisma.shoppingItem.deleteMany({
      where: {
        ...(sharing.shareShopping && sharing.householdId
          ? { householdId: sharing.householdId }
          : { userId }),
        purchased: true,
      },
    });
  }

  private getQuantityInBaseUnit(
    quantity: number,
    usedUnit: string,
    baseUnit: string,
    conversions: any[],
  ): number {
    const u = usedUnit.toLowerCase();
    const base = baseUnit.toLowerCase();

    if (u === base || u === "g" || u === "ml") {
      return quantity;
    }

    if (u === "kg") return quantity * 1000;
    if (u === "l") return quantity * 1000;

    if (conversions && conversions.length > 0) {
      const conversion = conversions.find(
        (c: any) => c.unitName.toLowerCase() === u,
      );
      if (conversion) {
        return quantity * conversion.gramsPerUnit;
      }
    }

    return quantity;
  }

  private addRecipeIngredients(
    recipe: any,
    ratio: number,
    map: Map<number, ShoppingItem>,
    selections: any[] = [],
    homeRecipeServings: Map<number, number> = new Map(),
  ) {
    for (const ri of recipe.ingredients || []) {
      const usedUnit = ri.unit || ri.ingredient.unit;
      const baseUnit = ri.ingredient.unit;
      const conversions = ri.ingredient.conversions || [];

      const quantityInBase = this.getQuantityInBaseUnit(
        ri.quantity,
        usedUnit,
        baseUnit,
        conversions,
      );
      const adjustedQuantity = quantityInBase * ratio;

      const existing = map.get(ri.ingredient.id);
      if (existing) {
        existing.totalQuantity += adjustedQuantity;
      } else {
        map.set(ri.ingredient.id, {
          ingredientId: ri.ingredient.id,
          name: ri.ingredient.name,
          unit: baseUnit,
          totalQuantity: adjustedQuantity,
          quantityAtHome: 0,
          quantityToBuy: 0,
        });
      }
    }

    for (const comp of recipe.components || []) {
      const selectedOption = selections.find((s: any) =>
        comp.options.some((o: any) => o.id === s.optionId),
      );

      let option;
      if (selections.length > 0) {
        // User made explicit selections - only use what they selected
        if (selectedOption) {
          option = comp.options.find(
            (o: any) => o.id === selectedOption.optionId,
          );
        } else if (comp.isOptional) {
          // Optional component not in selections = user disabled it
          continue;
        } else {
          // Required component not in selections - use default
          option =
            comp.options.find((o: any) => o.isDefault) || comp.options[0];
        }
      } else {
        // No selections provided - use defaults
        option = comp.options.find((o: any) => o.isDefault) || comp.options[0];
        // Skip optional components that are disabled by default
        if (comp.isOptional && !comp.defaultEnabled) continue;
      }

      if (!option) continue;

      if (option.recipe) {
        const recipeServings = option.recipe.servings || 1;
        const usedServings = option.recipeServings || recipeServings;
        const recipeRatio = ratio * (usedServings / recipeServings);

        // Check if user has this sub-recipe at home
        const homeServings = homeRecipeServings.get(option.recipe.id) || 0;
        if (homeServings >= usedServings * ratio) {
          // User has enough of this recipe at home, skip its ingredients
          continue;
        }

        // Calculate how much we need to make
        const servingsNeeded = Math.max(0, usedServings * ratio - homeServings);
        const adjustedRatio = servingsNeeded / recipeServings;

        if (adjustedRatio > 0) {
          this.addRecipeIngredients(
            option.recipe,
            adjustedRatio,
            map,
            [],
            homeRecipeServings,
          );
        }
      } else if (option.ingredient) {
        const usedUnit = option.unit || option.ingredient.unit;
        const baseUnit = option.ingredient.unit;
        const conversions = option.ingredient.conversions || [];

        const quantityInBase = this.getQuantityInBaseUnit(
          option.quantity || 1,
          usedUnit,
          baseUnit,
          conversions,
        );
        const adjustedQuantity = quantityInBase * ratio;

        const existing = map.get(option.ingredient.id);
        if (existing) {
          existing.totalQuantity += adjustedQuantity;
        } else {
          map.set(option.ingredient.id, {
            ingredientId: option.ingredient.id,
            name: option.ingredient.name,
            unit: baseUnit,
            totalQuantity: adjustedQuantity,
            quantityAtHome: 0,
            quantityToBuy: 0,
          });
        }
      }
    }
  }

  async markAsCooked(
    planId: number,
    userId: number,
    leftoverServings: number,
    leftoverLocation: string = "nevera",
  ): Promise<{
    success: boolean;
    ingredientsDeducted: number;
    leftoversSaved: boolean;
  }> {
    const plan = await prisma.weekPlan.findFirst({
      where: { id: planId, userId },
      include: this.weekPlanInclude,
    });

    if (!plan) {
      throw new Error("Plan no encontrado");
    }

    const sharing = await this.getSharingContext(userId);
    const homeWhereBase =
      sharing.shareHome && sharing.householdId
        ? { householdId: sharing.householdId }
        : { userId };

    let ingredientsDeducted = 0;
    const ingredientsNeeded = new Map<
      number,
      { quantity: number; unit: string }
    >();

    if (plan.recipe) {
      const ratio = plan.servings / plan.recipe.servings;
      this.collectIngredients(
        plan.recipe,
        ratio,
        ingredientsNeeded,
        plan.selections || [],
      );
    }

    // Cargar overrides de conversión del usuario para los ingredientes que se van a deducir
    // (conversiones como "botella", "bolsa", etc. se guardan en IngredientConversionUserOverride)
    const neededIngredientIds = Array.from(ingredientsNeeded.keys());
    const cookConvOverrideMap = new Map<
      number,
      { unitName: string; gramsPerUnit: number }[]
    >();
    if (neededIngredientIds.length > 0) {
      const cookConvOverrides =
        await prisma.ingredientConversionUserOverride.findMany({
          where: { userId, ingredientId: { in: neededIngredientIds } },
        });
      for (const co of cookConvOverrides) {
        if (!cookConvOverrideMap.has(co.ingredientId))
          cookConvOverrideMap.set(co.ingredientId, []);
        cookConvOverrideMap
          .get(co.ingredientId)!
          .push({ unitName: co.unitName, gramsPerUnit: co.gramsPerUnit });
      }
    }

    for (const [ingredientId, needed] of ingredientsNeeded) {
      let remainingToDeduct = needed.quantity;

      const homeItems = await prisma.homeItem.findMany({
        where: { ...homeWhereBase, ingredientId },
        include: { ingredient: { include: { conversions: true } } },
        orderBy: { addedAt: "asc" },
      });

      for (const item of homeItems) {
        if (remainingToDeduct <= 0) break;

        const baseUnit = item.ingredient?.unit || "g";
        // Combinar conversiones globales + overrides del usuario para convertir correctamente
        const globalConversions: any[] = item.ingredient?.conversions || [];
        const globalUnitNames = new Set(
          globalConversions.map((c: any) => c.unitName.toLowerCase()),
        );
        const extraConversions = (
          cookConvOverrideMap.get(ingredientId) ?? []
        ).filter((co) => !globalUnitNames.has(co.unitName.toLowerCase()));
        const conversions = [...globalConversions, ...extraConversions];

        const itemQuantityInBase = this.getQuantityInBaseUnit(
          item.quantity,
          item.unit,
          baseUnit,
          conversions,
        );

        if (itemQuantityInBase <= remainingToDeduct) {
          remainingToDeduct -= itemQuantityInBase;
          await prisma.homeItem.delete({ where: { id: item.id } });
          ingredientsDeducted++;
        } else {
          const newQuantityInBase = itemQuantityInBase - remainingToDeduct;
          remainingToDeduct = 0;
          // Mantener la unidad original del home item si es posible
          // Ej: 1 botella → usar 500ml → queda 0.5 botella (no 500ml)
          let newQuantity = newQuantityInBase;
          let newUnit = baseUnit;
          if (item.unit.toLowerCase() !== baseUnit.toLowerCase()) {
            const conv = conversions.find(
              (c: any) => c.unitName.toLowerCase() === item.unit.toLowerCase(),
            );
            if (conv && conv.gramsPerUnit > 0) {
              newQuantity = newQuantityInBase / conv.gramsPerUnit;
              newUnit = item.unit;
            }
          }
          await prisma.homeItem.update({
            where: { id: item.id },
            data: { quantity: newQuantity, unit: newUnit },
          });
          ingredientsDeducted++;
          remainingToDeduct = 0;
        }
      }
    }

    let leftoversSaved = false;
    if (leftoverServings > 0 && plan.recipeId) {
      await prisma.homeItem.create({
        data: {
          userId,
          ...(sharing.shareHome && sharing.householdId
            ? { householdId: sharing.householdId }
            : {}),
          recipeId: plan.recipeId,
          location: leftoverLocation,
          quantity: leftoverServings,
          unit: "raciones",
        },
      });
      leftoversSaved = true;
    }

    await prisma.weekPlan.update({
      where: { id: planId },
      data: { cooked: true },
    });

    // Check alerts for deducted ingredients
    for (const [ingredientId, needed] of ingredientsNeeded) {
      const remainingItems = await prisma.homeItem.findMany({
        where: { ...homeWhereBase, ingredientId },
      });
      const totalRemaining = remainingItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
      await alertService.checkAndCreateAlerts({
        userId,
        ingredientId,
        triggerType: "COOK",
        beforeQty: totalRemaining + needed.quantity,
        afterQty: totalRemaining,
      });
    }

    return { success: true, ingredientsDeducted, leftoversSaved };
  }

  private collectIngredients(
    recipe: any,
    ratio: number,
    map: Map<number, { quantity: number; unit: string }>,
    selections: any[] = [],
  ) {
    for (const ri of recipe.ingredients || []) {
      const usedUnit = ri.unit || ri.ingredient.unit;
      const baseUnit = ri.ingredient.unit;
      const conversions = ri.ingredient.conversions || [];

      const quantityInBase = this.getQuantityInBaseUnit(
        ri.quantity,
        usedUnit,
        baseUnit,
        conversions,
      );

      const current = map.get(ri.ingredient.id);
      if (current) {
        current.quantity += quantityInBase * ratio;
      } else {
        map.set(ri.ingredient.id, {
          quantity: quantityInBase * ratio,
          unit: baseUnit,
        });
      }
    }

    for (const comp of recipe.components || []) {
      const selectedOption = selections.find((s: any) =>
        comp.options.some((o: any) => o.id === s.optionId),
      );

      let option;
      if (selections.length > 0) {
        if (selectedOption) {
          option = comp.options.find(
            (o: any) => o.id === selectedOption.optionId,
          );
        } else if (comp.isOptional) {
          continue;
        } else {
          option =
            comp.options.find((o: any) => o.isDefault) || comp.options[0];
        }
      } else {
        option = comp.options.find((o: any) => o.isDefault) || comp.options[0];
        if (comp.isOptional && !comp.defaultEnabled) continue;
      }

      if (!option) continue;

      if (option.recipe) {
        const recipeServings = option.recipe.servings || 1;
        const usedServings = option.recipeServings || recipeServings;
        const recipeRatio = ratio * (usedServings / recipeServings);
        this.collectIngredients(option.recipe, recipeRatio, map, []);
      } else if (option.ingredient) {
        const usedUnit = option.unit || option.ingredient.unit;
        const baseUnit = option.ingredient.unit;
        const conversions = option.ingredient.conversions || [];

        const quantityInBase = this.getQuantityInBaseUnit(
          option.quantity || 1,
          usedUnit,
          baseUnit,
          conversions,
        );

        const current = map.get(option.ingredient.id);
        if (current) {
          current.quantity += quantityInBase * ratio;
        } else {
          map.set(option.ingredient.id, {
            quantity: quantityInBase * ratio,
            unit: baseUnit,
          });
        }
      }
    }
  }

  async markAsConsumed(
    planId: number,
    userId: number,
    myPercentage: number = 100,
    householdShares: { userId: number; percentage: number }[] = [],
  ): Promise<{ success: boolean; servingsDeducted: number }> {
    const plan = await prisma.weekPlan.findFirst({
      where: { id: planId, userId, type: "meal" },
      include: this.weekPlanInclude,
    });

    if (!plan) {
      throw new Error("Plan no encontrado o no es de tipo comida");
    }

    if (plan.consumed) {
      throw new Error("Esta comida ya fue consumida");
    }

    const isPercentage = (value: unknown) =>
      typeof value === "number" && value >= 0 && value <= 100;
    if (
      !isPercentage(myPercentage) ||
      !Array.isArray(householdShares) ||
      !householdShares.every((share) => isPercentage(share?.percentage))
    ) {
      throw new Error("Los porcentajes deben estar entre 0 y 100");
    }

    const sharing = await this.getSharingContext(userId);
    if (householdShares.length > 0) {
      const members = sharing.householdId
        ? await prisma.householdMember.findMany({
            where: { householdId: sharing.householdId },
            select: { userId: true },
          })
        : [];
      const memberIds = new Set(members.map((member) => member.userId));
      if (!householdShares.every((share) => memberIds.has(share.userId))) {
        throw new Error("Solo puedes repartir con miembros de tu hogar");
      }
    }
    const homeWhereBase =
      sharing.shareHome && sharing.householdId
        ? { householdId: sharing.householdId }
        : { userId };

    // Calcular cuántas raciones se descontan del inventario en total
    // (solo las raciones que se consumen, no las que quedan en casa)
    const totalConsumedPct =
      myPercentage + householdShares.reduce((s, sh) => s + sh.percentage, 0);
    const totalConsumedFraction = Math.min(1, totalConsumedPct / 100);
    const servingsToDeduct = plan.servings * totalConsumedFraction;

    let servingsDeducted = 0;

    if (plan.recipeId) {
      let remainingServings = servingsToDeduct;

      const homeItems = await prisma.homeItem.findMany({
        where: { ...homeWhereBase, recipeId: plan.recipeId },
        orderBy: { addedAt: "asc" },
      });

      for (const item of homeItems) {
        if (remainingServings <= 0) break;

        if (item.quantity <= remainingServings) {
          remainingServings -= item.quantity;
          servingsDeducted += item.quantity;
          await prisma.homeItem.delete({ where: { id: item.id } });
        } else {
          const newQuantity = item.quantity - remainingServings;
          servingsDeducted += remainingServings;
          await prisma.homeItem.update({
            where: { id: item.id },
            data: { quantity: newQuantity },
          });
          remainingServings = 0;
        }
      }
    }

    // Si se comparte, ajustar las raciones del plan del usuario actual
    // para que su registro de nutrición solo cuente su porción
    const myServings =
      myPercentage < 100
        ? Math.round(((plan.servings * myPercentage) / 100) * 100) / 100
        : plan.servings;

    await prisma.weekPlan.update({
      where: { id: planId },
      data: {
        consumed: true,
        ...(myPercentage < 100 ? { servings: myServings } : {}),
      },
    });

    // Crear entradas de consumo para los miembros del hogar que participan
    for (const share of householdShares) {
      if (share.percentage > 0 && plan.recipeId) {
        const memberServings =
          Math.round(((plan.servings * share.percentage) / 100) * 100) / 100;
        await prisma.weekPlan.create({
          data: {
            userId: share.userId,
            recipeId: plan.recipeId,
            plannedDate: plan.plannedDate,
            servings: memberServings,
            type: "meal",
            consumed: true,
          },
        });
      }
    }

    // Check alerts for consumed recipe
    if (plan.recipeId) {
      const remainingItems = await prisma.homeItem.findMany({
        where: { ...homeWhereBase, recipeId: plan.recipeId },
      });
      const totalRemaining = remainingItems.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
      await alertService.checkAndCreateAlerts({
        userId,
        recipeId: plan.recipeId,
        triggerType: "CONSUME",
        beforeQty: totalRemaining + servingsDeducted,
        afterQty: totalRemaining,
      });
    }

    return { success: true, servingsDeducted };
  }

  private mapWeekPlanWithDetails(plan: any): WeekPlanWithDetails {
    return {
      id: plan.id,
      version: plan.version,
      plannedDate: plan.plannedDate,
      servings: plan.servings,
      type: plan.type || "meal",
      cooked: plan.cooked || false,
      consumed: plan.consumed || false,
      userId: plan.userId,
      recipeId: plan.recipeId,
      ingredientId: plan.ingredientId || null,
      ingredientQty: plan.ingredientQty || null,
      ingredientUnit: plan.ingredientUnit || null,
      manualTitle: plan.manualTitle || null,
      manualCalories: plan.manualCalories ?? null,
      manualProtein: plan.manualProtein ?? null,
      manualCarbs: plan.manualCarbs ?? null,
      manualFat: plan.manualFat ?? null,
      manualFiber: plan.manualFiber ?? null,
      manualNotes: plan.manualNotes || null,
      mealTime: plan.mealTime || null,
      createdAt: plan.createdAt,
      recipe: plan.recipe
        ? {
            id: plan.recipe.id,
            title: plan.recipe.title,
            description: plan.recipe.description,
            instructions: plan.recipe.instructions,
            imageUrl: plan.recipe.imageUrl,
            servings: plan.recipe.servings,
            isPublic: plan.recipe.isPublic,
            userId: plan.recipe.userId,
            createdAt: plan.recipe.createdAt,
            updatedAt: plan.recipe.updatedAt,
            ingredients: (plan.recipe.ingredients || []).map((ri: any) => ({
              id: ri.ingredient.id,
              name: ri.ingredient.name,
              unit: ri.ingredient.unit,
              quantity: ri.quantity,
            })),
            components: (plan.recipe.components || []).map((comp: any) => ({
              id: comp.id,
              name: comp.name,
              sortOrder: comp.sortOrder,
              isOptional: comp.isOptional,
              options: comp.options.map((opt: any) => ({
                id: opt.id,
                name: opt.name,
                isDefault: opt.isDefault,
                recipeId: opt.recipeId,
                ingredientId: opt.ingredientId,
                quantity: opt.quantity,
                unit: opt.unit,
                recipeServings: opt.recipeServings,
              })),
            })),
          }
        : (plan.recipeSnapshot as any) ?? null,
      ingredient: plan.ingredient
        ? {
            id: plan.ingredient.id,
            name: plan.ingredient.name,
            unit: plan.ingredient.unit,
            imageUrl: plan.ingredient.imageUrl || null,
          }
        : null,
      selections: plan.selections
        ? plan.selections.map((s: any) => ({
            optionId: s.optionId,
            option: {
              id: s.option.id,
              name: s.option.name,
              isDefault: s.option.isDefault,
              recipeId: s.option.recipeId,
              ingredientId: s.option.ingredientId,
              quantity: s.option.quantity,
              unit: s.option.unit,
            },
          }))
        : [],
    };
  }
}

export const shoppingService = new ShoppingService();
