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
import { instanceBackupService } from "../services/instanceBackup.service";
import { auditService } from "../services/audit.service";
import { adminService, externalFoodService, mediaService } from "../services";
import { ExternalFoodCandidate, ExternalFoodSource } from "../services/externalFood.service";
import { searchSupermarketPrices } from "../services/supermarketPrice.service";
import { authMiddleware, adminMiddleware, AuthRequest } from "../middlewares";

@JsonController("/admin")
@UseBefore(authMiddleware, adminMiddleware)
export class AdminController {
  /** @openapi
   * /api/admin/audit/history:
   *   get: { tags: [Admin], summary: "(Admin) Historial de recetas e ingredientes (un año)", responses: { 200: { description: Eventos } } }
   */
  @Get("/audit/history")
  async auditHistory(
    @QueryParam("type") type?: string,
    @QueryParam("entityId") entityId?: number,
    @QueryParam("page") page?: number,
    @QueryParam("pageSize") pageSize?: number,
  ) {
    return auditService.history({ type, entityId, page, pageSize });
  }

  /** @openapi
   * /api/admin/audit/recent:
   *   get: { tags: [Admin], summary: "(Admin) Lo último creado", responses: { 200: { description: Recetas e ingredientes } } }
   */
  @Get("/audit/recent")
  async auditRecent(@QueryParam("limit") limit?: number) {
    return auditService.recent(limit);
  }

  /** @openapi
   * /api/admin/audit/recipes:
   *   get: { tags: [Admin], summary: "(Admin) Calidad de las recetas, solo lectura", responses: { 200: { description: Hallazgos } } }
   */
  @Get("/audit/recipes")
  async auditRecipes(
    @QueryParam("issue") issue?: string,
    @QueryParam("page") page?: number,
    @QueryParam("pageSize") pageSize?: number,
  ) {
    return auditService.recipeQuality({ issue, page, pageSize });
  }

  /** @openapi
   * /api/admin/audit/dismiss:
   *   post: { tags: [Admin], summary: "(Admin) Marcar un hallazgo como falso positivo", responses: { 200: { description: Guardado } } }
   */
  @Post("/audit/dismiss")
  async auditDismiss(@Body() body: { type?: string; entityId?: number; rule?: string }) {
    if (!["recipe", "ingredient"].includes(String(body?.type)) || !Number.isInteger(body?.entityId) || !body?.rule) {
      throw { httpCode: 400, message: "Indica type, entityId y rule" };
    }
    return auditService.dismiss(body.type!, body.entityId!, body.rule);
  }

  /** @openapi
   * /api/admin/instance-backup:
   *   get: { tags: [Admin], summary: "(Admin) Estado de la copia diaria de la instancia", responses: { 200: { description: Estado } } }
   *   put: { tags: [Admin], summary: "(Admin) Activar o desactivar la copia diaria", responses: { 200: { description: Estado } } }
   * /api/admin/instance-backup/run:
   *   post: { tags: [Admin], summary: "(Admin) Lanzar una copia ahora; el resultado se consulta en el estado", responses: { 200: { description: Estado } } }
   */
  @Get("/instance-backup")
  async instanceBackupStatus() {
    return instanceBackupService.status();
  }

  @Put("/instance-backup")
  async setInstanceBackup(@Body() body: { enabled?: unknown }) {
    if (typeof body?.enabled !== "boolean") throw { httpCode: 400, message: "enabled debe ser true o false" };
    return instanceBackupService.setEnabled(body.enabled);
  }

  @Post("/instance-backup/run")
  async runInstanceBackup() {
    const status = await instanceBackupService.status();
    if (!status.available) throw { httpCode: 409, message: "No hay destino de copias: define BACKUP_PATH" };
    if (status.running) throw { httpCode: 409, message: "Ya hay una copia en curso" };
    // Puede tardar minutos: el resultado queda en el estado.
    instanceBackupService.run().catch((error) => console.error("Copia de seguridad fallida:", error.message));
    return { ...status, running: true };
  }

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
   * /api/admin/users:
   *   post:
   *     tags: [Admin]
   *     summary: (Admin) Crear una cuenta
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [email, password, name]
   *             properties:
   *               email: { type: string, format: email }
   *               password: { type: string }
   *               name: { type: string }
   *               username:
   *                 type: string
   *                 description: Opcional. Sirve para entrar en lugar del correo
   *     responses:
   *       201:
   *         description: Cuenta creada
   *       400:
   *         description: Email o usuario en uso, o datos inválidos
   */
  @Post("/users")
  @HttpCode(201)
  async createUser(
    @Body()
    body: { email?: string; password?: string; name?: string; username?: string },
  ) {
    const { email, password, name, username } = body;
    if (!email || !password || !name) {
      throw { httpCode: 400, message: "Todos los campos son requeridos" };
    }
    return adminService.createUser({
      email: String(email),
      password,
      name: String(name),
      username,
    });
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
   * /api/admin/users/{id}/access:
   *   put:
   *     tags: [Admin]
   *     summary: Cambiar el nombre de usuario o la contraseña de otra persona (admin)
   *     description: Al cambiar la contraseña se cierran sus sesiones y se retiran sus conexiones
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
   *             properties:
   *               username:
   *                 type: string
   *               password:
   *                 type: string
   *     responses:
   *       200:
   *         description: Acceso actualizado
   *       400:
   *         description: Datos inválidos
   *       404:
   *         description: Usuario no encontrado
   */
  @Put("/users/:id/access")
  async setAccess(
    @Param("id") id: number,
    @Body() body: { username?: string | null; password?: string },
    @Req() req: AuthRequest,
  ) {
    // La propia se cambia desde el perfil, que pide la actual.
    if (id === req.userId && body.password !== undefined) {
      throw {
        httpCode: 400,
        message: "Cambia tu propia contraseña desde tu perfil",
      };
    }
    return adminService.setAccess(id, {
      username: body.username,
      password: body.password,
    });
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

  /** @openapi
   * /api/admin/media/external:
   *   get: { tags: [Admin], summary: "(Admin) Enlaces de imagen externos y dónde se usan", responses: { 200: { description: Inventario } } }
   */
  @Get("/media/external")
  async externalImages() {
    return mediaService.externalInventory();
  }

  /** @openapi
   * /api/admin/media/migrate:
   *   post: { tags: [Admin], summary: "(Admin) Guardar en el servidor las imágenes elegidas", responses: { 200: { description: Resultado por enlace } } }
   */
  @Post("/media/migrate")
  async migrateImages(@Body() body: { urls?: unknown }) {
    const urls = Array.isArray(body?.urls) ? body.urls.filter((url): url is string => typeof url === "string") : [];
    if (urls.length === 0 || urls.length > 50) {
      throw { httpCode: 400, message: "Selecciona entre 1 y 50 imágenes" };
    }
    return mediaService.migrate([...new Set(urls)]);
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
