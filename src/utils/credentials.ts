import { Prisma, PrismaClient, User } from "@prisma/client";

const prisma = new PrismaClient();

// bcrypt ignora en silencio lo que pase de 72 bytes.
const MAX_PASSWORD_BYTES = 72;
const MAX_USERNAME_LENGTH = 40;

export function assertPassword(password: unknown): asserts password is string {
  if (typeof password !== "string" || password.length === 0) {
    throw { httpCode: 400, message: "La contraseña no puede estar vacía" };
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw { httpCode: 400, message: "La contraseña es demasiado larga" };
  }
}

/** Devuelve el nombre de usuario listo para guardar, o null si se deja vacío. */
export function normalizeUsername(username: unknown): string | null {
  if (username === null || username === undefined) return null;
  const value = String(username).trim();
  if (!value) return null;
  // Sin @ nunca puede confundirse con el correo de otra persona.
  if (value.length > MAX_USERNAME_LENGTH || /[\s@]/.test(value)) {
    throw {
      httpCode: 400,
      message: `El nombre de usuario no puede llevar espacios ni @, y tiene un máximo de ${MAX_USERNAME_LENGTH} caracteres`,
    };
  }
  return value;
}

/**
 * Busca una cuenta por correo o nombre de usuario sin distinguir mayúsculas.
 * Si varios correos antiguos solo se diferencian en eso, exige el exacto.
 */
export async function findUserByIdentifier(
  identifier: string,
): Promise<User | null> {
  const value = identifier.trim();
  if (!value) return null;
  const column = value.includes("@")
    ? Prisma.sql`lower("email")`
    : Prisma.sql`lower("username")`;
  const rows = await prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT "id" FROM "User" WHERE ${column} = lower(${value})`,
  );
  if (rows.length === 0) return null;
  const users = await prisma.user.findMany({
    where: { id: { in: rows.map((row) => row.id) } },
  });
  if (users.length === 1) return users[0];
  return users.find((user) => user.email === value) ?? null;
}

export async function assertIdentifierFree(
  identifier: string,
  exceptUserId: number | null,
  message: string,
): Promise<void> {
  const value = identifier.trim();
  const rows = await prisma.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT "id" FROM "User" WHERE lower("email") = lower(${value}) OR lower("username") = lower(${value})`,
  );
  if (rows.some((row) => row.id !== exceptUserId)) {
    throw { httpCode: 400, message };
  }
}
