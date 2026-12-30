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
  UseBefore,
  HttpCode,
} from "routing-controllers";
import { adminService, externalFoodService, mediaService } from "../services";
import { ExternalFoodCandidate, ExternalFoodSource } from "../services/externalFood.service";
import { searchSupermarketPrices } from "../services/supermarketPrice.service";
import { authMiddleware, adminMiddleware, AuthRequest } from "../middlewares";

@JsonController("/admin")
@UseBefore(authMiddleware, adminMiddleware)
export class AdminController {
  @Post("/supermarket-prices/search")
  async searchSupermarketPrices(@Body() body?: { query?: string }) {
    return searchSupermarketPrices(body?.query);
  }

  /**
   * @swagger
   * /api/admin/users:
   *   get:
   *     tags: [Admin]
   *     summary: (Admin) Listar todos los usuarios
   *     parameters:
   *       - in: query
   *         name: page
   *         schema: { type: integer }
   *       - in: query
   *         name: pageSize
   *         schema: { type: integer }
   *       - in: query
   *         name: search
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Lista paginada de usuarios
   */
  @Get("/users")
  async getUsers(
    @QueryParam("page") page?: number,
    @QueryParam("pageSize") pageSize?: number,
    @QueryParam("search") search?: string,
  ) {
    return adminService.getAllUsers({ page, pageSize, search });
  }

  /**
   * @swagger
   * /api/admin/users/{id}/role:
   *   put:
   *     tags: [Admin]
   *     summary: (Admin) Cambiar rol de usuario
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [role]
   *             properties:
   *               role: { type: string, enum: [USER, ADMIN] }
   *     responses:
   *       200:
   *         description: Rol actualizado
   */
  @Put("/users/:id/role")
  async setRole(
    @Param("id") id: number,
    @Body() body: { role: "USER" | "ADMIN" },
    @Req() req: AuthRequest,
  ) {
    if (!body.role || !["USER", "ADMIN"].includes(body.role)) {
      throw { httpCode: 400, message: "Role debe ser USER o ADMIN" };
    }
    // No puede quitarse admin a sí mismo
    if (id === req.userId) {
      throw { httpCode: 400, message: "No puedes cambiar tu propio rol" };
    }
    return adminService.setRole(id, body.role);
  }

  /**
   * @swagger
   * /api/admin/users/{id}:
   *   delete:
   *     tags: [Admin]
   *     summary: (Admin) Eliminar usuario
   */
  @Delete("/users/:id")
  @HttpCode(204)
  async deleteUser(@Param("id") id: number, @Req() req: AuthRequest) {
    if (id === req.userId) {
      throw { httpCode: 400, message: "No puedes eliminarte a ti mismo" };
    }
    await adminService.deleteUser(id);
    return null;
  }

  /**
   * @swagger
   * /api/admin/ingredients/pending:
   *   get:
   *     tags: [Admin]
   *     summary: (Admin) Listar ingredientes pendientes de aprobación
   *     responses:
   *       200:
   *         description: Ingredientes con status PENDING
   */
  @Get("/ingredients/pending")
  async getPendingIngredients() {
    return adminService.getPendingIngredients();
  }

  @Get("/ingredients/external/search")
  async searchExternalIngredients(
    // Keep this as a primitive at runtime. routing-controllers tries to JSON
    // parse union/type-alias query parameters before invoking the handler.
    @QueryParam("source") source: string,
    @QueryParam("q") query: string,
  ) {
    if (!(["USDA", "OPEN_FOOD_FACTS"] as string[]).includes(source)) {
      throw { httpCode: 400, message: "Fuente externa no válida" };
    }
    return externalFoodService.search(source as ExternalFoodSource, query || "");
  }

  @Post("/ingredients/external/import")
  @HttpCode(201)
  async importExternalIngredient(
    @Body() candidate: ExternalFoodCandidate,
    @Req() req: AuthRequest,
  ) {
    return externalFoodService.importCandidate(candidate, req.userId!);
  }

  @Post("/media/sync")
  async syncMedia() {
    return mediaService.syncDatabaseImages();
  }

  /**
   * @swagger
   * /api/admin/proposals/pending:
   *   get:
   *     tags: [Admin]
   *     summary: (Admin) Listar propuestas pendientes de revisión
   *     responses:
   *       200:
   *         description: Propuestas con status PENDING
   */
  @Get("/proposals/pending")
  async getPendingProposals() {
    return adminService.getPendingProposals();
  }

  @Get("/ingredients/audit")
  async getIngredientAudit(
    @QueryParam("page") page?: number,
    @QueryParam("pageSize") pageSize?: number,
    @QueryParam("search") search?: string,
    @QueryParam("issue") issue?: string,
  ) {
    return adminService.getIngredientAudit({ page, pageSize, search, issue });
  }

  @Post("/ingredients/audit/export")
  async exportIngredients(@Body() body: { ids?: number[] }) {
    return adminService.exportIngredients(body?.ids ?? []);
  }

  @Post("/ingredients/audit/import")
  async importIngredients(
    @Body() body: { payload?: unknown; dryRun?: boolean },
    @Req() req: AuthRequest,
  ) {
    return adminService.importIngredients(body?.payload, req.userId!, Boolean(body?.dryRun));
  }

  @Patch("/ingredients/:id/reviewed")
  async markIngredientReviewed(@Param("id") id: number, @Req() req: AuthRequest) {
    return adminService.markIngredientReviewed(id, req.userId!);
  }

  @Post("/ingredients/merge")
  async mergeIngredients(
    @Body() body: { targetId?: number; sourceIds?: number[] },
    @Req() req: AuthRequest,
  ) {
    return adminService.mergeIngredients(Number(body?.targetId), body?.sourceIds ?? [], req.userId!);
  }
}
