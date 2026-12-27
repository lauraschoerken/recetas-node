import { JsonController, Get, Post, Body, Req, Res } from "routing-controllers";
import { Request, Response } from "express";
import { accessKeyService, assistantService } from "../services";

/**
 * Punto de conexión para asistentes, con el protocolo MCP sobre HTTP.
 * No guarda estado: cada petición se identifica con una clave personal.
 */
@JsonController("/mcp")
export class AssistantController {
  /**
   * @swagger
   * /api/mcp:
   *   post:
   *     tags: [Asistente]
   *     summary: Conexión de un asistente (MCP)
   *     description: Usa una clave de /api/access-keys en la cabecera Authorization
   *     responses:
   *       200:
   *         description: Respuesta JSON-RPC
   *       202:
   *         description: Notificación recibida
   *       401:
   *         description: Clave no válida o retirada
   */
  @Post("/")
  async handle(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const [scheme, key] = (req.headers.authorization ?? "").split(" ");
    const access =
      scheme === "Bearer" && key ? await accessKeyService.verify(key) : null;
    if (!access) {
      return res
        .status(401)
        .set("WWW-Authenticate", "Bearer")
        .json({ error: "Clave no válida o retirada" });
    }

    const messages = Array.isArray(body) ? body : [body];
    const replies = [];
    for (const message of messages) {
      const reply = await assistantService.handle(message, access);
      if (reply) replies.push(reply);
    }
    if (replies.length === 0) return res.status(202).end();
    return res.json(Array.isArray(body) ? replies : replies[0]);
  }

  /** No hay avisos del servidor, así que no se abre ningún canal. */
  @Get("/")
  async noStream(@Res() res: Response) {
    return res.status(405).set("Allow", "POST").json({ error: "Usa POST" });
  }
}
