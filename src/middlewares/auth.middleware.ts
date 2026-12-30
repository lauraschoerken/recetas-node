import { Request, Response, NextFunction } from "express";
import { PrismaClient } from "@prisma/client";
import { verifyAuthToken } from "../services/authToken";

const prisma = new PrismaClient();

export interface AuthRequest extends Request {
  userId?: number;
  userRole?: string;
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

  const token = parts[1];

  try {
    const decoded = verifyAuthToken(token);

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { id: true, role: true },
    });

    if (!user) {
      res.status(401).json({ error: "Usuario no encontrado" });
      return;
    }

    req.userId = user.id;
    req.userRole = user.role || "USER";
    next();
  } catch {
    res.status(401).json({ error: "Token inválido" });
  }
};
