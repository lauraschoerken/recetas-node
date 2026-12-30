import { Prisma, PrismaClient } from "@prisma/client";

/** Quién hace el cambio, para el historial. Solo vale dentro de la transacción en curso. */
export const setActor = (db: PrismaClient | Prisma.TransactionClient, userId?: number) =>
  db.$executeRaw`SELECT set_config('app.actor_id', ${String(userId ?? "")}, TRUE)`;

export function asActor<T>(
  db: PrismaClient,
  userId: number | undefined,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await setActor(tx, userId);
    return write(tx);
  });
}
