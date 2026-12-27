import { PrismaClient } from "@prisma/client";
import { createHash, randomBytes } from "crypto";

const prisma = new PrismaClient();

const PREFIX = "ma_";
const MAX_KEYS_PER_USER = 10;
const LAST_USED_INTERVAL_MS = 60 * 1000;

const publicFields = {
  id: true,
  name: true,
  canWrite: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export class AccessKeyService {
  async list(userId: number) {
    return prisma.accessKey.findMany({
      where: { userId },
      select: publicFields,
      orderBy: { createdAt: "desc" },
    });
  }

  /** La clave completa solo se devuelve aquí: después no se puede recuperar. */
  async create(userId: number, name: string, canWrite: boolean) {
    const trimmed = name.trim().slice(0, 60);
    if (!trimmed) throw { httpCode: 400, message: "Ponle un nombre a la conexión" };
    if ((await prisma.accessKey.count({ where: { userId } })) >= MAX_KEYS_PER_USER) {
      throw {
        httpCode: 400,
        message: "Tienes demasiadas conexiones. Quita alguna que no uses",
      };
    }
    const key = PREFIX + randomBytes(32).toString("base64url");
    const created = await prisma.accessKey.create({
      data: { userId, name: trimmed, canWrite, keyHash: hashKey(key) },
      select: publicFields,
    });
    return { ...created, key };
  }

  async revoke(userId: number, id: number): Promise<boolean> {
    const { count } = await prisma.accessKey.deleteMany({
      where: { id, userId },
    });
    return count > 0;
  }

  async verify(
    key: string,
  ): Promise<{ userId: number; canWrite: boolean } | null> {
    if (!key.startsWith(PREFIX)) return null;
    const found = await prisma.accessKey.findUnique({
      where: { keyHash: hashKey(key) },
    });
    if (!found) return null;
    if (
      !found.lastUsedAt ||
      Date.now() - found.lastUsedAt.getTime() > LAST_USED_INTERVAL_MS
    ) {
      await prisma.accessKey.updateMany({
        where: { id: found.id },
        data: { lastUsedAt: new Date() },
      });
    }
    return { userId: found.userId, canWrite: found.canWrite };
  }
}

export const accessKeyService = new AccessKeyService();
