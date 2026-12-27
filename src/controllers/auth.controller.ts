import {
  JsonController,
  Post,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Req,
  UseBefore,
  HttpCode,
} from "routing-controllers";
import { authService, sessionService } from "../services";
import { authMiddleware, AuthRequest } from "../middlewares";
import { Request } from "express";
import { addressAttempts } from "../utils/attemptLimiter";
import { getClientAddress } from "../utils/clientAddress";

const assertAddressAllowed = (address: string) => {
  if (addressAttempts.isBlocked(address)) {
    throw {
      httpCode: 429,
      message: "Demasiados intentos. Espera unos minutos y vuelve a probar",
    };
  }
};

@JsonController("/auth")
export class AuthController {
  /**
   * @swagger
   * /api/auth/login:
   *   post:
   *     tags: [Auth]
   *     summary: Iniciar sesión
   *     security: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [identifier, password]
   *             properties:
   *               identifier:
   *                 type: string
   *                 description: Correo o nombre de usuario. También se acepta en `email`
   *                 example: usuario@ejemplo.com
   *               password:
   *                 type: string
   *                 example: "123456"
   *     responses:
   *       200:
   *         description: Login exitoso
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 token:
   *                   type: string
   *                 user:
   *                   $ref: '#/components/schemas/User'
   *       401:
   *         description: Credenciales inválidas
   *       429:
   *         description: Demasiados intentos
   */
  @Post("/login")
  async login(
    @Body() body: { identifier?: string; email?: string; password: string },
    @Req() req: Request,
  ) {
    const identifier = body.identifier ?? body.email;

    if (!identifier || !body.password) {
      throw {
        httpCode: 400,
        message: "Escribe tu usuario o email y la contraseña",
      };
    }
    const address = getClientAddress(req);
    assertAddressAllowed(address);

    try {
      return await authService.login(
        { identifier: String(identifier), password: String(body.password) },
        req.headers["user-agent"],
      );
    } catch (error: any) {
      if (error?.httpCode === 401) addressAttempts.register(address);
      throw error;
    }
  }

  /**
   * @swagger
   * /api/auth/me:
   *   get:
   *     tags: [Auth]
   *     summary: Obtener usuario actual
   *     responses:
   *       200:
   *         description: Datos del usuario
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/User'
   *       401:
   *         description: No autenticado
   */
  @Get("/me")
  @UseBefore(authMiddleware)
  async me(@Req() req: AuthRequest) {
    if (!req.userId) {
      throw { httpCode: 401, message: "No autorizado" };
    }

    const user = await authService.getUserById(req.userId);

    if (!user) {
      throw { httpCode: 404, message: "Usuario no encontrado" };
    }

    return user;
  }

  /**
   * @swagger
   * /api/auth/account:
   *   put:
   *     tags: [Auth]
   *     summary: Actualizar datos de la cuenta
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name:
   *                 type: string
   *                 example: Juan García
   *               email:
   *                 type: string
   *                 format: email
   *                 example: nuevo@ejemplo.com
   *               username:
   *                 type: string
   *                 description: Vacío para quitarlo
   *                 example: juan
   *               imageUrl:
   *                 type: string
   *                 example: https://ejemplo.com/avatar.jpg
   *     responses:
   *       200:
   *         description: Cuenta actualizada
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/User'
   *       400:
   *         description: Error de validación
   *       401:
   *         description: No autenticado
   */
  @Put("/account")
  @UseBefore(authMiddleware)
  async updateAccount(
    @Req() req: AuthRequest,
    @Body()
    body: {
      name?: string;
      email?: string;
      username?: string | null;
      imageUrl?: string;
    },
  ) {
    return authService.updateAccount(req.userId!, body);
  }

  /**
   * @swagger
   * /api/auth/change-password:
   *   post:
   *     tags: [Auth]
   *     summary: Cambiar contraseña
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [currentPassword, newPassword]
   *             properties:
   *               currentPassword:
   *                 type: string
   *                 example: "123456"
   *               newPassword:
   *                 type: string
   *                 example: "nuevaPass123"
   *     responses:
   *       200:
   *         description: Contraseña cambiada. Se cierran las demás sesiones
   *       400:
   *         description: Contraseña actual incorrecta o nueva contraseña vacía
   *       401:
   *         description: No autenticado
   */
  @Post("/change-password")
  @UseBefore(authMiddleware)
  async changePassword(
    @Req() req: AuthRequest,
    @Body() body: { currentPassword: string; newPassword: string },
  ) {
    if (!req.userId) throw { httpCode: 401, message: "No autorizado" };
    if (!body.currentPassword || !body.newPassword) {
      throw { httpCode: 400, message: "Ambas contraseñas son requeridas" };
    }
    return authService.changePassword(
      req.userId,
      req.sessionId!,
      body.currentPassword,
      body.newPassword,
    );
  }

  /**
   * @swagger
   * /api/auth/sessions:
   *   get:
   *     tags: [Auth]
   *     summary: Listar mis sesiones abiertas
   *     responses:
   *       200:
   *         description: Sesiones abiertas, con la actual marcada
   */
  @Get("/sessions")
  @UseBefore(authMiddleware)
  async getSessions(@Req() req: AuthRequest) {
    return sessionService.list(req.userId!, req.sessionId!);
  }

  /**
   * @swagger
   * /api/auth/sessions:
   *   delete:
   *     tags: [Auth]
   *     summary: Cerrar todas mis sesiones menos la actual
   *     responses:
   *       200:
   *         description: Número de sesiones cerradas
   */
  @Delete("/sessions")
  @UseBefore(authMiddleware)
  async closeOtherSessions(@Req() req: AuthRequest) {
    return {
      closed: await sessionService.closeOthers(req.userId!, req.sessionId!),
    };
  }

  /**
   * @swagger
   * /api/auth/sessions/{id}:
   *   delete:
   *     tags: [Auth]
   *     summary: Cerrar una de mis sesiones
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       204:
   *         description: Sesión cerrada
   *       404:
   *         description: Sesión no encontrada
   */
  @Delete("/sessions/:id")
  @HttpCode(204)
  @UseBefore(authMiddleware)
  async closeSession(@Param("id") id: string, @Req() req: AuthRequest) {
    if (!(await sessionService.close(req.userId!, id))) {
      throw { httpCode: 404, message: "Sesión no encontrada" };
    }
    return null;
  }

  /**
   * @swagger
   * /api/auth/logout:
   *   post:
   *     tags: [Auth]
   *     summary: Cerrar la sesión actual
   *     responses:
   *       204:
   *         description: Sesión cerrada
   */
  @Post("/logout")
  @HttpCode(204)
  @UseBefore(authMiddleware)
  async logout(@Req() req: AuthRequest) {
    await sessionService.close(req.userId!, req.sessionId!);
    return null;
  }
}
