import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../utils/jwtSecret";

const prisma = new PrismaClient();

const SESSION_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_INTERVAL_MS = 60 * 60 * 1000;
const MAX_USER_AGENT = 300;

export class SessionService {
  /** Abre una sesión y devuelve el token que la identifica. */
  async open(userId: number, userAgent?: string): Promise<string> {
    const now = new Date();
    await prisma.session.deleteMany({
      where: { userId, expiresAt: { lte: now } },
    });
    const session = await prisma.session.create({
      data: {
        userId,
        userAgent: userAgent?.slice(0, MAX_USER_AGENT) || null,
        expiresAt: new Date(now.getTime() + SESSION_DAYS * DAY_MS),
      },
    });
    return jwt.sign({ userId, sid: session.id }, getJwtSecret(), {
      algorithm: "HS256",
      expiresIn: `${SESSION_DAYS}d`,
    });
  }

  /** Comprueba el token y que su sesión siga abierta. */
  async verify(
    token: string,
  ): Promise<{ userId: number; role: string; sessionId: string } | null> {
    let payload: { userId?: number; sid?: string };
    try {
      payload = jwt.verify(token, getJwtSecret(), {
        algorithms: ["HS256"],
      }) as typeof payload;
    } catch {
      return null;
    }
    if (!payload.sid || !payload.userId) return null;

    const session = await prisma.session.findUnique({
      where: { id: payload.sid },
      include: { user: { select: { id: true, role: true } } },
    });
    const now = Date.now();
    if (
      !session ||
      session.userId !== payload.userId ||
      session.expiresAt.getTime() <= now
    ) {
      return null;
    }
    if (now - session.lastSeenAt.getTime() > LAST_SEEN_INTERVAL_MS) {
      await prisma.session.updateMany({
        where: { id: session.id },
        data: { lastSeenAt: new Date(now) },
      });
    }
    return {
      userId: session.user.id,
      role: session.user.role || "USER",
      sessionId: session.id,
    };
  }

  async list(userId: number, currentId: string) {
    const sessions = await prisma.session.findMany({
      where: { userId, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: "desc" },
      select: {
        id: true,
        userAgent: true,
        createdAt: true,
        lastSeenAt: true,
        expiresAt: true,
      },
    });
    return sessions.map((session) => ({
      ...session,
      current: session.id === currentId,
    }));
  }

  async close(userId: number, id: string): Promise<boolean> {
    const { count } = await prisma.session.deleteMany({
      where: { id, userId },
    });
    return count > 0;
  }

  async closeOthers(userId: number, currentId: string): Promise<number> {
    const { count } = await prisma.session.deleteMany({
      where: { userId, id: { not: currentId } },
    });
    return count;
  }
}

export const sessionService = new SessionService();
