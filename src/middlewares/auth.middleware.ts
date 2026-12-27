import { Request, Response, NextFunction } from "express";
import { sessionService } from "../services/session.service";

export interface AuthRequest extends Request {
  userId?: number;
  userRole?: string;
  sessionId?: string;
}

export const authMiddleware = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    res.status(401).json({ error: "Token no proporcionado" });
    return;
  }

  const parts = authHeader.split(" ");

  if (parts.length !== 2 || parts[0] !== "Bearer") {
    res.status(401).json({ error: "Token mal formado" });
    return;
  }

  let session: Awaited<ReturnType<typeof sessionService.verify>>;
  try {
    session = await sessionService.verify(parts[1]);
  } catch (error) {
    // Un fallo de la base de datos no debe cerrar la sesión en el navegador.
    next(error);
    return;
  }

  if (!session) {
    res.status(401).json({ error: "Sesión cerrada o caducada" });
    return;
  }

  req.userId = session.userId;
  req.userRole = session.role;
  req.sessionId = session.sessionId;
  next();
};
