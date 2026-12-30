import { Prisma, PrismaClient } from "@prisma/client";
import {
  CreateIngredientThresholdDto,
  CreateRecipeThresholdDto,
  UpdateAlertDto,
} from "../domain";
import { householdService } from "./household.service";

const prisma = new PrismaClient();

export const alertService = {
  async getAlertScope(userId: number, db: Prisma.TransactionClient = prisma): Promise<{
    useSharedAlerts: boolean;
    householdId: number | null;
  }> {
    const member = await db.householdMember.findFirst({
      where: { userId },
      select: { householdId: true },
    });
    const householdId = member?.householdId;
    if (!householdId) return { useSharedAlerts: false, householdId: null };

    const household = await db.household.findUnique({
      where: { id: householdId },
      select: { shareAlerts: true },
    });

    return {
      useSharedAlerts: !!household?.shareAlerts,
      householdId,
    };
  },

  async getHomeScope(userId: number): Promise<{
    useSharedHome: boolean;
    householdId: number | null;
  }> {
    const householdId = await householdService.getHouseholdId(userId);
    if (!householdId) return { useSharedHome: false, householdId: null };

    const household = await prisma.household.findUnique({
      where: { id: householdId },
      select: { shareHome: true },
    });

    return {
      useSharedHome: !!household?.shareHome,
      householdId,
    };
  },

  // ── Thresholds ──

  async getIngredientThresholds(userId: number) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    return prisma.ingredientMinThreshold.findMany({
      where: { userId },
      include: {
        ingredient: {
          select: { id: true, name: true, unit: true, preferredUnit: true },
        },
      },
    });
  },

  async setIngredientThreshold(
    dto: CreateIngredientThresholdDto,
    userId: number,
  ) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    const result = await prisma.ingredientMinThreshold.upsert({
      where: {
        ingredientId_userId: { ingredientId: dto.ingredientId, userId },
      },
      update: { minQuantity: dto.minQuantity, unit: dto.unit },
      create: {
        ingredientId: dto.ingredientId,
        minQuantity: dto.minQuantity,
        unit: dto.unit,
        userId,
      },
    });

    // Retroactively check current stock — same logic as getTotalQuantity in homeItem.service
    const hId = await householdService.getHouseholdId(userId);
    const hh = hId
      ? await prisma.household.findUnique({
          where: { id: hId },
          select: { shareHome: true },
        })
      : null;
    const stockWhere = hh?.shareHome
      ? { householdId: hId!, ingredientId: dto.ingredientId }
      : { userId, ingredientId: dto.ingredientId };
    const stockAgg = await prisma.homeItem.aggregate({
      where: stockWhere,
      _sum: { quantity: true },
    });
    const totalStock = stockAgg._sum.quantity || 0;
    // Las alertas sí pueden ser compartidas con el hogar (scope de alertas)
    const alertScope = await this.getAlertScope(userId);
    await prisma.stockAlert.deleteMany({
      where: {
        ingredientId: dto.ingredientId,
        status: { in: ["OPEN", "VIEWED", "SNOOZED"] },
        ...(alertScope.useSharedAlerts && alertScope.householdId
          ? { householdId: alertScope.householdId }
          : { userId }),
      },
    });
    if (totalStock < dto.minQuantity) {
      await this.checkAndCreateAlerts({
        userId,
        ingredientId: dto.ingredientId,
        triggerType: "THRESHOLD_SET",
        beforeQty: totalStock,
        afterQty: totalStock,
      });
    }

    return result;
  },

  async deleteIngredientThreshold(ingredientId: number, userId: number) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    await prisma.ingredientMinThreshold.deleteMany({
      where: { ingredientId, userId },
    });
    return { success: true };
  },

  async getRecipeThresholds(userId: number) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    return prisma.recipeMinThreshold.findMany({
      where: { userId },
      include: { recipe: { select: { id: true, title: true } } },
    });
  },

  async setRecipeThreshold(dto: CreateRecipeThresholdDto, userId: number) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    const result = await prisma.recipeMinThreshold.upsert({
      where: { recipeId_userId: { recipeId: dto.recipeId, userId } },
      update: { minServings: dto.minServings },
      create: {
        recipeId: dto.recipeId,
        minServings: dto.minServings,
        userId,
      },
    });

    // Retroactively check current stock — same logic as getTotalRecipeServings in homeItem.service
    const hId = await householdService.getHouseholdId(userId);
    const hh = hId
      ? await prisma.household.findUnique({
          where: { id: hId },
          select: { shareHome: true },
        })
      : null;
    const stockWhere = hh?.shareHome
      ? { householdId: hId!, recipeId: dto.recipeId }
      : { userId, recipeId: dto.recipeId };
    const stockAgg = await prisma.homeItem.aggregate({
      where: stockWhere,
      _sum: { quantity: true },
    });
    const totalServings = stockAgg._sum.quantity || 0;
    // Las alertas sí pueden ser compartidas con el hogar (scope de alertas)
    const alertScope = await this.getAlertScope(userId);
    await prisma.stockAlert.deleteMany({
      where: {
        recipeId: dto.recipeId,
        status: { in: ["OPEN", "VIEWED", "SNOOZED"] },
        ...(alertScope.useSharedAlerts && alertScope.householdId
          ? { householdId: alertScope.householdId }
          : { userId }),
      },
    });
    if (totalServings < dto.minServings) {
      await this.checkAndCreateAlerts({
        userId,
        recipeId: dto.recipeId,
        triggerType: "THRESHOLD_SET",
        beforeQty: totalServings,
        afterQty: totalServings,
      });
    }

    return result;
  },

  async deleteRecipeThreshold(recipeId: number, userId: number) {
    // Thresholds son siempre del usuario, nunca compartidos con el hogar
    await prisma.recipeMinThreshold.deleteMany({
      where: { recipeId, userId },
    });
    return { success: true };
  },

  // ── Alerts ──

  async getAlerts(userId: number, includeResolved = false) {
    const scope = await this.getAlertScope(userId);
    const statusFilter = includeResolved
      ? {}
      : { status: { in: ["OPEN", "VIEWED", "SNOOZED"] } };

    const snoozedFilter = {
      OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: new Date() } }],
    };

    return prisma.stockAlert.findMany({
      where: {
        ...(scope.useSharedAlerts && scope.householdId
          ? { householdId: scope.householdId }
          : { userId }),
        ...statusFilter,
        ...snoozedFilter,
      },
      orderBy: { createdAt: "desc" },
    });
  },

  async getUnreadCount(userId: number) {
    const scope = await this.getAlertScope(userId);
    return prisma.stockAlert.count({
      where: {
        ...(scope.useSharedAlerts && scope.householdId
          ? { householdId: scope.householdId }
          : { userId }),
        status: "OPEN",
        OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: new Date() } }],
      },
    });
  },

  async updateAlert(alertId: number, dto: UpdateAlertDto, userId: number) {
    const scope = await this.getAlertScope(userId);
    const alert = await prisma.stockAlert.findFirst({
      where: {
        id: alertId,
        ...(scope.useSharedAlerts && scope.householdId
          ? { householdId: scope.householdId }
          : { userId }),
      },
    });
    if (!alert) throw new Error("Alerta no encontrada");

    const data: any = { status: dto.status };
    if (dto.status === "SNOOZED" && dto.snoozedUntil) {
      data.snoozedUntil = new Date(dto.snoozedUntil);
    }

    const updated = await prisma.stockAlert.update({
      where: { id: alertId },
      data,
    });

    if (dto.addToShopping && alert.ingredientId) {
      const householdId = await householdService.getHouseholdId(userId);
      const household = householdId
        ? await prisma.household.findUnique({ where: { id: householdId } })
        : null;
      const deficit = alert.minimum - alert.afterQty;
      const quantity = Math.max(deficit, 1);
      const ingredient = await prisma.ingredient.findUnique({
        where: { id: alert.ingredientId },
      });
      if (ingredient) {
        await prisma.shoppingItem.create({
          data: {
            quantity,
            unit: ingredient.unit,
            userId,
            ingredientId: alert.ingredientId,
            ...(household?.shareShopping && householdId ? { householdId } : {}),
          },
        });
      }
    }

    return updated;
  },

  // ── Alert generation (called from other services) ──

  async checkAndCreateAlerts(params: {
    userId: number;
    ingredientId?: number;
    recipeId?: number;
    triggerType: string;
    beforeQty: number;
    afterQty: number;
  }, db: Prisma.TransactionClient = prisma) {
    const { userId, ingredientId, recipeId, triggerType, beforeQty, afterQty } =
      params;
    const prisma = db;
    const scope = await this.getAlertScope(userId, db);
    const deltaQty = beforeQty - afterQty;

    if (ingredientId) {
      // Threshold siempre es del usuario concreto (nunca del hogar)
      const threshold = await prisma.ingredientMinThreshold.findFirst({
        where: { ingredientId, userId },
      });
      if (threshold && afterQty < threshold.minQuantity) {
        // Check for existing OPEN/VIEWED alert for this ingredient to avoid duplicates
        const existingAlert = await prisma.stockAlert.findFirst({
          where: {
            ingredientId,
            status: { in: ["OPEN", "VIEWED"] },
            ...(scope.useSharedAlerts && scope.householdId
              ? { householdId: scope.householdId }
              : { userId }),
          },
        });
        if (!existingAlert) {
          const ingredient = await prisma.ingredient.findUnique({
            where: { id: ingredientId },
          });
          await prisma.stockAlert.create({
            data: {
              status: "OPEN",
              triggerType,
              beforeQty,
              deltaQty,
              afterQty,
              minimum: threshold.minQuantity,
              message: `${ingredient?.name}: quedan ${afterQty} ${threshold.unit} (mínimo: ${threshold.minQuantity})`,
              userId,
              ingredientId,
              ...(scope.useSharedAlerts && scope.householdId
                ? { householdId: scope.householdId }
                : {}),
            },
          });
        }
      }
    }

    if (recipeId) {
      // Threshold siempre es del usuario concreto (nunca del hogar)
      const threshold = await prisma.recipeMinThreshold.findFirst({
        where: { recipeId, userId },
      });
      if (threshold && afterQty < threshold.minServings) {
        // Check for existing OPEN/VIEWED alert for this recipe to avoid duplicates
        const existingAlert = await prisma.stockAlert.findFirst({
          where: {
            recipeId,
            status: { in: ["OPEN", "VIEWED"] },
            ...(scope.useSharedAlerts && scope.householdId
              ? { householdId: scope.householdId }
              : { userId }),
          },
        });
        if (!existingAlert) {
          const recipe = await prisma.recipe.findUnique({
            where: { id: recipeId },
          });
          await prisma.stockAlert.create({
            data: {
              status: "OPEN",
              triggerType,
              beforeQty,
              deltaQty,
              afterQty,
              minimum: threshold.minServings,
              message: `${recipe?.title}: quedan ${afterQty} raciones (mínimo: ${threshold.minServings})`,
              userId,
              recipeId,
              ...(scope.useSharedAlerts && scope.householdId
                ? { householdId: scope.householdId }
                : {}),
            },
          });
        }
      }
    }
  },
};
