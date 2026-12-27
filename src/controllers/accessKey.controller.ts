import {
  JsonController,
  Get,
  Post,
  Delete,
  Param,
  Body,
  Req,
  UseBefore,
  HttpCode,
} from "routing-controllers";
import { accessKeyService } from "../services";
import { authMiddleware, AuthRequest } from "../middlewares";

@JsonController("/access-keys")
@UseBefore(authMiddleware)
export class AccessKeyController {
  /**
   * @swagger
   * /api/access-keys:
   *   get:
   *     tags: [Asistente]
   *     summary: Listar mis conexiones con asistentes
   *     responses:
   *       200:
   *         description: Conexiones, sin mostrar sus claves
   */
  @Get("/")
  async list(@Req() req: AuthRequest) {
    return accessKeyService.list(req.userId!);
  }

  /**
   * @swagger
   * /api/access-keys:
   *   post:
   *     tags: [Asistente]
   *     summary: Crear una conexión
   *     description: La clave solo se muestra en esta respuesta
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [name]
   *             properties:
   *               name:
   *                 type: string
   *               canWrite:
   *                 type: boolean
   *                 description: Permite crear y editar recetas propias
   *     responses:
   *       201:
   *         description: Conexión creada, con su clave
   */
  @Post("/")
  @HttpCode(201)
  async create(
    @Body() body: { name: string; canWrite?: boolean },
    @Req() req: AuthRequest,
  ) {
    return accessKeyService.create(
      req.userId!,
      String(body.name ?? ""),
      body.canWrite === true,
    );
  }

  /**
   * @swagger
   * /api/access-keys/{id}:
   *   delete:
   *     tags: [Asistente]
   *     summary: Quitar una conexión
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       204:
   *         description: Conexión retirada
   *       404:
   *         description: Conexión no encontrada
   */
  @Delete("/:id")
  @HttpCode(204)
  async revoke(@Param("id") id: number, @Req() req: AuthRequest) {
    if (!(await accessKeyService.revoke(req.userId!, id))) {
      throw { httpCode: 404, message: "Conexión no encontrada" };
    }
    return null;
  }
}
