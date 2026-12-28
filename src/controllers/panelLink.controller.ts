import {
  JsonController,
  Get,
  Post,
  Delete,
  Param,
  QueryParam,
  Body,
  Req,
  Res,
  UseBefore,
  HttpCode,
} from "routing-controllers";
import { Request, Response } from "express";
import { panelLinkService } from "../services";
import { PanelRequest, PanelTokenRequest } from "../services/panelLink.service";
import { authMiddleware, AuthRequest } from "../middlewares";

const requireLink = async (req: Request, ...scopes: string[]) => {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  const link =
    scheme === "Bearer" && token ? await panelLinkService.verify(token) : null;
  if (!link) {
    throw { httpCode: 401, message: "Conexión no válida o retirada" };
  }
  if (!scopes.some((scope) => link.scopes.split(" ").includes(scope))) {
    throw { httpCode: 403, message: "Household no tiene permiso para leer esto" };
  }
  return link;
};

@JsonController("/integrations/household")
export class PanelLinkController {
  /**
   * @swagger
   * /api/integrations/household/v1/authorize:
   *   post:
   *     tags: [Household]
   *     summary: Aceptar o rechazar la conexión con el panel Household
   *     responses:
   *       200:
   *         description: Dirección a la que volver
   *       400:
   *         description: Petición no válida o dirección no registrada
   */
  @Post("/v1/authorize")
  @HttpCode(200)
  @UseBefore(authMiddleware)
  async authorize(@Body() body: PanelRequest, @Req() req: AuthRequest) {
    return panelLinkService.authorize(req.userId!, body);
  }

  /**
   * @swagger
   * /api/integrations/household/v1/token:
   *   post:
   *     tags: [Household]
   *     summary: Canjear el código o renovar el acceso
   *     responses:
   *       200:
   *         description: Acceso de 15 minutos y clave de renovación
   *       400:
   *         description: Conexión no válida o retirada
   */
  @Post("/v1/token")
  @HttpCode(200)
  async token(@Body() body: PanelTokenRequest, @Res() res: Response) {
    const granted = await panelLinkService.exchange(body);
    // Household reconoce así que la conexión se retiró y deja de intentarlo.
    if (!granted) return res.status(400).json({ error: "invalid_grant" });
    return granted;
  }

  /**
   * @swagger
   * /api/integrations/household/v1/revoke:
   *   post:
   *     tags: [Household]
   *     summary: Retirar la conexión desde Household
   *     responses:
   *       204:
   *         description: Conexión retirada
   */
  @Post("/v1/revoke")
  @HttpCode(204)
  async revoke(@Body() body: { token?: string }) {
    await panelLinkService.revoke(body.token);
    return null;
  }

  /**
   * @swagger
   * /api/integrations/household/v1/me:
   *   get:
   *     tags: [Household]
   *     summary: Cuenta conectada
   *     responses:
   *       200:
   *         description: Cuenta y permisos
   */
  @Get("/v1/me")
  async me(@Req() req: Request) {
    const link = await requireLink(req, "profile.read");
    return {
      connectionId: link.id,
      account: await panelLinkService.account(link.userId),
      scopes: link.scopes.split(" "),
    };
  }

  /**
   * @swagger
   * /api/integrations/household/v1/summary:
   *   get:
   *     tags: [Household]
   *     summary: Comidas de un día y cosas por comprar
   *     parameters:
   *       - in: query
   *         name: date
   *         required: true
   *         schema:
   *           type: string
   *           format: date
   *     responses:
   *       200:
   *         description: Resumen, solo con lo que se haya permitido
   */
  @Get("/v1/summary")
  async summary(@QueryParam("date") date: string, @Req() req: Request) {
    const link = await requireLink(req, "mealplan.read", "shopping.read");
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") ||
      Number.isNaN(Date.parse(date))
    ) {
      throw { httpCode: 400, message: "date debe tener formato AAAA-MM-DD" };
    }
    return panelLinkService.summary(link, date);
  }

  /**
   * @swagger
   * /api/integrations/household/links:
   *   get:
   *     tags: [Household]
   *     summary: Mis conexiones con Household
   *     responses:
   *       200:
   *         description: Conexiones
   */
  @Get("/links")
  @UseBefore(authMiddleware)
  async list(@Req() req: AuthRequest) {
    return panelLinkService.list(req.userId!);
  }

  /**
   * @swagger
   * /api/integrations/household/links/{id}:
   *   delete:
   *     tags: [Household]
   *     summary: Quitar una conexión
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       204:
   *         description: Conexión retirada
   *       404:
   *         description: Conexión no encontrada
   */
  @Delete("/links/:id")
  @HttpCode(204)
  @UseBefore(authMiddleware)
  async remove(@Param("id") id: string, @Req() req: AuthRequest) {
    if (!(await panelLinkService.remove(req.userId!, id))) {
      throw { httpCode: 404, message: "Conexión no encontrada" };
    }
    return null;
  }
}
