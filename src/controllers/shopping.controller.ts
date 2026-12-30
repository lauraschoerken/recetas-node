import {
  JsonController,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Param,
  Body,
  QueryParam,
  Req,
  Res,
  UseBefore,
  HttpCode,
} from "routing-controllers";
import { Response } from "express";
import PDFDocument from "pdfkit";
import { shoppingService, homeItemService } from "../services";
import { authMiddleware, AuthRequest } from "../middlewares";
import { compareSupermarketPrices } from "../services/supermarketPrice.service";
import {
  isCalendarDay, readManualPatch, readWeekPlanIdempotencyKey, validMealTime,
  weekPlanBoundary, weekPlanDay,
} from "../utils/weekPlanContract";

@JsonController("")
@UseBefore(authMiddleware)
export class ShoppingController {
  @Post("/shopping-list/supermarket-prices")
  async getSupermarketPrices(@Body() body?: { queries?: string[] }) {
    const results = await compareSupermarketPrices(body?.queries);
    return results.map(({ query, offers }) => {
      const cheapest = offers.find((offer) => offer.match === "exact");
      return {
        query,
        offer: cheapest ? { price: cheapest.price, retailer: cheapest.retailer } : null,
      };
    });
  }

  /**
   * @swagger
   * /api/week-plan:
   *   get:
   *     tags: [Plan Semanal]
   *     summary: Obtener plan semanal
   *     parameters:
   *       - in: query
   *         name: startDate
   *         required: true
   *         schema:
   *           type: string
   *           format: date
   *         example: "2026-04-14"
   *       - in: query
   *         name: endDate
   *         required: true
   *         schema:
   *           type: string
   *           format: date
   *         example: "2026-04-20"
   *     responses:
   *       200:
   *         description: Entradas del plan semanal
   *         content:
   *           application/json:
   *             schema:
   *               type: array
   *               items:
   *                 $ref: '#/components/schemas/WeekPlan'
   *       400:
   *         description: startDate y endDate son requeridos
   */
  @Get("/week-plan")
  async getWeekPlan(
    @QueryParam("startDate") startDate: string,
    @QueryParam("endDate") endDate: string,
    @Req() req: AuthRequest,
  ) {
    if (!startDate || !endDate) {
      throw { httpCode: 400, message: "startDate y endDate son requeridos" };
    }

    const start = weekPlanBoundary(startDate, false);
    const end = weekPlanBoundary(endDate, true);
    if (start > end) throw { httpCode: 400, message: "startDate debe ser anterior o igual a endDate" };
    return shoppingService.getWeekPlan(req.userId!, start, end);
  }

  /**
   * @swagger
   * /api/week-plan/{id}:
   *   get:
   *     tags: [Plan Semanal]
   *     summary: Consultar una entrada propia y su versión
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: integer }
   *     responses:
   *       200:
   *         description: Entrada actual
   *       404:
   *         description: Entrada inexistente o ajena
   *   patch:
   *     tags: [Plan Semanal]
   *     summary: Corregir una entrada manual utilizando su versión
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: integer }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           example: { version: 1, manualCalories: 230, mealTime: null }
   *     responses:
   *       200:
   *         description: Entrada corregida
   *       400:
   *         description: Datos inválidos
   *       404:
   *         description: Entrada inexistente o ajena
   *       409:
   *         description: Versión obsoleta o entrada no manual
   *       428:
   *         description: Falta la versión
   */
  @Get("/week-plan/:id")
  async getWeekPlanEntry(@Param("id") id: number, @Req() req: AuthRequest) {
    const plan = await shoppingService.getWeekPlanEntry(id, req.userId!);
    if (!plan) throw { httpCode: 404, message: "Plan no encontrado" };
    return plan;
  }

  @Patch("/week-plan/:id")
  async editManualWeekPlanEntry(@Param("id") id: number, @Body() body: unknown, @Req() req: AuthRequest) {
    const { version, changes } = readManualPatch(body);
    return shoppingService.updateManualPlan(id, req.userId!, version, changes);
  }

  /**
   * @swagger
   * /api/week-plan:
   *   post:
   *     tags: [Plan Semanal]
   *     summary: Añadir entrada al plan semanal
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/CreateWeekPlan'
   *     responses:
   *       201:
   *         description: Entrada creada
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/WeekPlan'
   *       400:
   *         description: recipeId o ingredientId requerido, o plannedDate faltante
   */
  @Post("/week-plan")
  @HttpCode(201)
  async addToWeekPlan(
    @Body()
    body: {
      recipeId?: number;
      ingredientId?: number;
      ingredientQty?: number;
      ingredientUnit?: string;
      manualTitle?: string;
      manualCalories?: number;
      manualProtein?: number;
      manualCarbs?: number;
      manualFat?: number;
      manualFiber?: number;
      manualNotes?: string;
      mealTime?: string | null;
      consumed?: boolean;
      plannedDate: string;
      servings?: number;
      type?: string;
      selections?: number[];
    },
    @Req() req: AuthRequest,
  ) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw { httpCode: 400, message: "Se requiere un objeto JSON" };
    }
    const {
      recipeId,
      ingredientId,
      ingredientQty,
      ingredientUnit,
      plannedDate,
      servings,
      type,
      selections,
    } = body;

    if (body.manualTitle != null && typeof body.manualTitle !== "string") {
      throw { httpCode: 400, message: "manualTitle debe ser texto" };
    }
    if ([recipeId != null, ingredientId != null, !!body.manualTitle?.trim()].filter(Boolean).length !== 1) {
      throw {
        httpCode: 400,
        message: "Indica exactamente uno de recipeId, ingredientId o manualTitle",
      };
    }

    if (!isCalendarDay(plannedDate)) {
      throw { httpCode: 400, message: "plannedDate debe ser una fecha válida YYYY-MM-DD" };
    }

    if (body.mealTime !== "" && !validMealTime(body.mealTime)) {
      throw { httpCode: 400, message: "mealTime debe tener formato HH:mm" };
    }
    const validId = (value: number) => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
    if ((recipeId != null && !validId(recipeId)) || (ingredientId != null && !validId(ingredientId)) ||
        (selections != null && (!Array.isArray(selections) || selections.some((id) => !validId(id)) ||
          new Set(selections).size !== selections.length || (!recipeId && selections.length > 0)))) {
      throw { httpCode: 400, message: "Identificadores u opciones no válidos" };
    }
    if ((type != null && type !== "meal" && type !== "prep") ||
        (body.consumed !== undefined && typeof body.consumed !== "boolean") ||
        (body.manualNotes != null && typeof body.manualNotes !== "string") ||
        (ingredientUnit != null && (typeof ingredientUnit !== "string" || !ingredientUnit.trim())) ||
        [ingredientQty, servings].some((value) => value != null && (!Number.isFinite(value) || value <= 0))) {
      throw { httpCode: 400, message: "Datos de la entrada no válidos" };
    }

    for (const [field, value] of Object.entries({
      manualCalories: body.manualCalories,
      manualProtein: body.manualProtein,
      manualCarbs: body.manualCarbs,
      manualFat: body.manualFat,
      manualFiber: body.manualFiber,
    })) {
      if (value != null && (!Number.isFinite(value) || value < 0)) {
        throw { httpCode: 400, message: `${field} debe ser un número mayor o igual que 0` };
      }
    }

    return shoppingService.addToWeekPlan(
      {
        recipeId,
        ingredientId,
        ingredientQty,
        ingredientUnit,
        manualTitle: body.manualTitle,
        manualCalories: body.manualCalories,
        manualProtein: body.manualProtein,
        manualCarbs: body.manualCarbs,
        manualFat: body.manualFat,
        manualFiber: body.manualFiber,
        manualNotes: body.manualNotes,
        mealTime: body.mealTime,
        consumed: body.consumed,
        plannedDate,
        servings,
        type: (type as "meal" | "prep") || "meal",
        selections,
      },
      req.userId!,
      readWeekPlanIdempotencyKey(req.headers["idempotency-key"]),
    );
  }

  @Post("/week-plan/import")
  @HttpCode(201)
  async importWeekPlan(
    @Body() body: { entries?: unknown[] },
    @Req() req: AuthRequest,
  ) {
    if (!Array.isArray(body?.entries) || body.entries.length === 0) {
      throw { httpCode: 400, message: "entries debe ser un array no vacío" };
    }
    return shoppingService.importWeekPlan(
      body.entries, req.userId!, readWeekPlanIdempotencyKey(req.headers["idempotency-key"]),
    );
  }

  /**
   * @swagger
   * /api/week-plan/{id}:
   *   put:
   *     tags: [Plan Semanal]
   *     summary: Actualizar fecha de una entrada del plan
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [plannedDate]
   *             properties:
   *               plannedDate:
   *                 type: string
   *                 format: date
   *                 example: "2026-04-15"
   *     responses:
   *       200:
   *         description: Fecha actualizada
   *       404:
   *         description: Plan no encontrado
   */
  @Put("/week-plan/:id")
  async updatePlanDate(
    @Param("id") id: number,
    @Body() body: { plannedDate: string },
    @Req() req: AuthRequest,
  ) {
    const plannedDate = body?.plannedDate;

    if (!plannedDate) {
      throw { httpCode: 400, message: "plannedDate es requerido" };
    }

    const plan = await shoppingService.updatePlanDate(
      id,
      isCalendarDay(plannedDate) ? weekPlanDay(plannedDate) : weekPlanBoundary(plannedDate, false),
      req.userId!,
    );

    if (!plan) {
      throw { httpCode: 404, message: "Plan no encontrado" };
    }

    return plan;
  }

  /**
   * @swagger
   * /api/week-plan/{id}:
   *   delete:
   *     tags: [Plan Semanal]
   *     summary: Eliminar entrada del plan semanal
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       204:
   *         description: Entrada eliminada
   *       404:
   *         description: Plan no encontrado
   */
  @Delete("/week-plan/:id")
  @HttpCode(204)
  async removeFromWeekPlan(@Param("id") id: number, @Req() req: AuthRequest) {
    const removed = await shoppingService.removeFromWeekPlan(id, req.userId!);

    if (!removed) {
      throw { httpCode: 404, message: "Plan no encontrado" };
    }

    return null;
  }

  /**
   * @swagger
   * /api/week-plan/{id}/cook:
   *   post:
   *     tags: [Plan Semanal]
   *     summary: Marcar entrada como cocinada
   *     description: Marca la receta/ingrediente como cocinado y opcionalmente guarda sobras en el almacenamiento
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               leftoverServings:
   *                 type: number
   *                 example: 2
   *                 description: Raciones sobrantes a guardar
   *               leftoverLocation:
   *                 type: string
   *                 enum: [nevera, congelador, despensa]
   *                 example: nevera
   *     responses:
   *       200:
   *         description: Marcado como cocinado
   */
  @Post("/week-plan/:id/cook")
  async markAsCooked(
    @Param("id") id: number,
    @Body() body: { leftoverServings?: number; leftoverLocation?: string },
    @Req() req: AuthRequest,
  ) {
    const leftoverServings = body.leftoverServings || 0;
    const leftoverLocation = body.leftoverLocation || "nevera";

    return shoppingService.markAsCooked(
      id,
      req.userId!,
      leftoverServings,
      leftoverLocation,
    );
  }

  /**
   * @swagger
   * /api/week-plan/{id}/consume:
   *   post:
   *     tags: [Plan Semanal]
   *     summary: Marcar entrada como consumida
   *     description: Marca la comida como consumida. Soporta reparto entre miembros del hogar. Si se incluye `myPercentage` y `householdShares`, solo se descuenta del inventario la porción consumida y se crean registros de consumo para cada miembro.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               myPercentage:
   *                 type: number
   *                 example: 30
   *                 description: Porcentaje que consume el usuario actual (0-100, por defecto 100)
   *               householdShares:
   *                 type: array
   *                 description: Reparto para otros miembros del hogar
   *                 items:
   *                   type: object
   *                   required: [userId, percentage]
   *                   properties:
   *                     userId:
   *                       type: integer
   *                       example: 2
   *                     percentage:
   *                       type: number
   *                       example: 50
   *     responses:
   *       200:
   *         description: Marcado como consumido
   */
  @Post("/week-plan/:id/consume")
  async markAsConsumed(
    @Param("id") id: number,
    @Body()
    body: {
      myPercentage?: number;
      householdShares?: { userId: number; percentage: number }[];
    },
    @Req() req: AuthRequest,
  ) {
    return shoppingService.markAsConsumed(
      id,
      req.userId!,
      body.myPercentage ?? 100,
      body.householdShares ?? [],
    );
  }

  /**
   * @swagger
   * /api/shopping-list:
   *   get:
   *     tags: [Lista de Compra]
   *     summary: Obtener lista de la compra generada del plan semanal
   *     description: Si no se pasan fechas, devuelve todos los ítems pendientes desde hoy en adelante
   *     parameters:
   *       - in: query
   *         name: startDate
   *         required: false
   *         schema:
   *           type: string
   *           format: date
   *       - in: query
   *         name: endDate
   *         required: false
   *         schema:
   *           type: string
   *           format: date
   *     responses:
   *       200:
   *         description: Lista de la compra calculada
   *         content:
   *           application/json:
   *             schema:
   *               type: array
   *               items:
   *                 $ref: '#/components/schemas/ShoppingItem'
   */
  @Get("/shopping-list")
  async getShoppingList(
    @QueryParam("startDate") startDate: string,
    @QueryParam("endDate") endDate: string,
    @Req() req: AuthRequest,
  ) {
    const start = startDate ? new Date(startDate) : undefined;
    const end = endDate ? new Date(endDate) : undefined;

    return shoppingService.generateShoppingList(req.userId!, start, end);
  }

  @Get("/preferences/dislikes")
  async getDislikes(@Req() req: AuthRequest) {
    return shoppingService.getDislikes(req.userId!);
  }

  @Post("/preferences/dislikes/ingredient/:id")
  async markIngredientDisliked(
    @Param("id") id: number,
    @Body() body: { note?: string },
    @Req() req: AuthRequest,
  ) {
    return shoppingService.markIngredientDisliked(id, req.userId!, body.note);
  }

  @Post("/preferences/dislikes/product/:id")
  async markProductDisliked(
    @Param("id") id: number,
    @Body() body: { note?: string },
    @Req() req: AuthRequest,
  ) {
    return shoppingService.markProductDisliked(id, req.userId!, body.note);
  }

  @Delete("/preferences/dislikes/:type/:id")
  @HttpCode(204)
  async removeDislike(
    @Param("type") type: string,
    @Param("id") id: number,
    @Req() req: AuthRequest,
  ) {
    if (type !== "ingredient" && type !== "product") {
      throw { httpCode: 400, message: "Tipo de exclusión no válido" };
    }
    const removed = await shoppingService.removeDislike(type, id, req.userId!);
    if (!removed) throw { httpCode: 404, message: "Preferencia no encontrada" };
    return null;
  }

  /**
   * @swagger
   * /api/shopping-list/add:
   *   post:
   *     tags: [Lista de Compra]
   *     summary: Añadir items manualmente a la lista de la compra
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [items]
   *             properties:
   *               items:
   *                 type: array
   *                 items:
   *                   type: object
   *                   required: [ingredientId, quantity, unit]
   *                   properties:
   *                     ingredientId:
   *                       type: integer
   *                       example: 1
   *                     quantity:
   *                       type: number
   *                       example: 500
   *                     unit:
   *                       type: string
   *                       example: g
   *     responses:
   *       201:
   *         description: Items añadidos
   *       400:
   *         description: items requerido y no vacío
   */
  @Post("/shopping-list/add")
  @HttpCode(201)
  async addToShoppingList(
    @Body()
    body: {
      items: { ingredientId: number; quantity: number; unit: string }[];
    },
    @Req() req: AuthRequest,
  ) {
    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      throw {
        httpCode: 400,
        message: "items es requerido y debe ser un array no vacío",
      };
    }

    return shoppingService.addManualItems(body.items, req.userId!);
  }

  /**
   * @swagger
   * /api/shopping-list/manual/{ingredientId}:
   *   delete:
   *     tags: [Lista de Compra]
   *     summary: Eliminar item manual de la lista de la compra
   *     parameters:
   *       - in: path
   *         name: ingredientId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       204:
   *         description: Item eliminado
   *       404:
   *         description: Item no encontrado
   */
  @Delete("/shopping-list/manual/:ingredientId")
  @HttpCode(204)
  async deleteManualShoppingItem(
    @Param("ingredientId") ingredientId: number,
    @Req() req: AuthRequest,
  ) {
    const deleted = await shoppingService.deleteManualItem(
      ingredientId,
      req.userId!,
    );
    if (!deleted) {
      throw { httpCode: 404, message: "Item no encontrado" };
    }
    return null;
  }

  /**
   * @swagger
   * /api/shopping-list/add-product:
   *   post:
   *     tags: [Lista de Compra]
   *     summary: Añadir un producto a la lista de la compra
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [productId, quantity, unit]
   *             properties:
   *               productId:
   *                 type: integer
   *               quantity:
   *                 type: number
   *               unit:
   *                 type: string
   *     responses:
   *       201:
   *         description: Producto añadido
   *       400:
   *         description: Datos inválidos
   */
  @Post("/shopping-list/add-product")
  @HttpCode(201)
  async addProductToShoppingList(
    @Body() body: { productId: number; quantity: number; unit: string },
    @Req() req: AuthRequest,
  ) {
    if (!body.productId || !body.quantity || !body.unit) {
      throw {
        httpCode: 400,
        message: "productId, quantity y unit son requeridos",
      };
    }
    return shoppingService.addProductItem(
      body.productId,
      body.quantity,
      body.unit,
      req.userId!,
    );
  }

  /**
   * @swagger
   * /api/shopping-list/mark-purchased:
   *   post:
   *     tags: [Lista de Compra]
   *     summary: Marcar items como comprados y moverlos al almacenamiento
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [items]
   *             properties:
   *               items:
   *                 type: array
   *                 items:
   *                   type: object
   *                   required: [ingredientId, quantity, unit]
   *                   properties:
   *                     ingredientId:
   *                       type: integer
   *                     quantity:
   *                       type: number
   *                     unit:
   *                       type: string
   *     responses:
   *       200:
   *         description: Resultado de cada item procesado
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 results:
   *                   type: array
   *                   items:
   *                     type: object
   *                     properties:
   *                       ingredientId:
   *                         type: integer
   *                       success:
   *                         type: boolean
   *                       homeItemId:
   *                         type: integer
   *                       error:
   *                         type: string
   */
  @Post("/shopping-list/mark-purchased")
  async markPurchased(
    @Body()
    body: { items: { ingredientId: number; quantity: number; unit: string }[] },
    @Req() req: AuthRequest,
  ) {
    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      throw {
        httpCode: 400,
        message: "items es requerido y debe ser un array no vacío",
      };
    }

    const results = [];
    for (const item of body.items) {
      try {
        const homeItem = await homeItemService.addFromPurchase(
          req.userId!,
          item.ingredientId,
          item.quantity,
          item.unit,
        );
        await shoppingService.markShoppingItemPurchased(
          item.ingredientId,
          req.userId!,
        );
        results.push({
          ingredientId: item.ingredientId,
          success: true,
          homeItemId: homeItem.id,
        });
      } catch (e: any) {
        results.push({
          ingredientId: item.ingredientId,
          success: false,
          error: e.message,
        });
      }
    }
    return { results };
  }

  /**
   * @swagger
   * /api/shopping-list/export/pdf:
   *   post:
   *     tags: [Lista de Compra]
   *     summary: Exportar lista de la compra como PDF
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [items]
   *             properties:
   *               items:
   *                 type: array
   *                 items:
   *                   type: object
   *                   properties:
   *                     name: { type: string }
   *                     quantityToBuy: { type: number }
   *                     unit: { type: string }
   *               weekLabel:
   *                 type: string
   *     responses:
   *       200:
   *         description: PDF generado
   *         content:
   *           application/pdf:
   *             schema:
   *               type: string
   *               format: binary
   *       400:
   *         description: No hay items
   */
  @Post("/shopping-list/export/pdf")
  async exportShoppingListPdf(
    @Body()
    body: {
      items: { name: string; quantityToBuy: number; unit: string }[];
      weekLabel?: string;
    },
    @Req() req: AuthRequest,
    @Res() res: Response,
  ) {
    if (!body.items || body.items.length === 0) {
      throw { httpCode: 400, message: "No hay items para exportar" };
    }

    const doc = new PDFDocument({ margin: 50, size: "A4" });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));

    await new Promise<void>((resolve, reject) => {
      doc.on("end", resolve);
      doc.on("error", reject);

      doc
        .fontSize(20)
        .font("Helvetica-Bold")
        .text("Lista de la Compra", { align: "center" });

      if (body.weekLabel) {
        doc
          .moveDown(0.4)
          .fontSize(11)
          .font("Helvetica")
          .fillColor("#666666")
          .text(body.weekLabel, { align: "center" });
      }

      doc
        .moveDown(0.8)
        .moveTo(50, doc.y)
        .lineTo(545, doc.y)
        .strokeColor("#dddddd")
        .stroke()
        .moveDown(0.6);

      doc.fontSize(12).font("Helvetica").fillColor("#000000");
      for (const item of body.items) {
        const qty =
          item.quantityToBuy % 1 === 0
            ? String(item.quantityToBuy)
            : item.quantityToBuy.toFixed(1);
        doc.text(`\u2022  ${item.name}: ${qty} ${item.unit}`, { indent: 10 });
      }

      doc.end();
    });

    const pdfBuffer = Buffer.concat(chunks);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="lista-compra.pdf"',
    );
    res.send(pdfBuffer);
    return res;
  }
}
