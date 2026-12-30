import { PrismaClient, User } from "@prisma/client";
import bcrypt from "bcrypt";
import { LoginDto, AuthResponse, UserResponse } from "../domain";
import { accountAttempts } from "../utils/attemptLimiter";
import {
  assertIdentifierFree,
  assertPassword,
  findUserByIdentifier,
  normalizeUsername,
} from "../utils/credentials";
import { sessionService } from "./session.service";
import { mediaService } from "./media.service";

const prisma = new PrismaClient();

const INVALID_CREDENTIALS = {
  httpCode: 401,
  message: "Credenciales inválidas",
};
const TOO_MANY_ATTEMPTS = {
  httpCode: 429,
  message: "Demasiados intentos. Espera unos minutos y vuelve a probar",
};
// Se compara también cuando la cuenta no existe, para tardar lo mismo.
const UNKNOWN_USER_HASH = bcrypt.hashSync("cuenta-inexistente", 10);

const toUserResponse = (user: User): UserResponse => ({
  id: user.id,
  email: user.email,
  username: user.username || undefined,
  name: user.name,
  imageUrl: user.imageUrl || undefined,
  role: user.role,
});

export class AuthService {
  async login(data: LoginDto, userAgent?: string): Promise<AuthResponse> {
    const user = await findUserByIdentifier(data.identifier);
    const attemptKey = user
      ? `user:${user.id}`
      : `name:${data.identifier.trim().toLowerCase()}`;
    if (accountAttempts.isBlocked(attemptKey)) throw TOO_MANY_ATTEMPTS;

    const validPassword = await bcrypt.compare(
      data.password,
      user?.password ?? UNKNOWN_USER_HASH,
    );
    if (!user || !validPassword) {
      accountAttempts.register(attemptKey);
      throw INVALID_CREDENTIALS;
    }

    accountAttempts.clear(attemptKey);
    return {
      user: toUserResponse(user),
      token: await sessionService.open(user.id, userAgent),
    };
  }

  async getUserById(id: number): Promise<UserResponse | null> {
    const user = await prisma.user.findUnique({ where: { id } });
    return user ? toUserResponse(user) : null;
  }

  async updateAccount(
    userId: number,
    data: {
      name?: string;
      email?: string;
      username?: string | null;
      imageUrl?: string;
    },
  ): Promise<UserResponse> {
    const current = await prisma.user.findUnique({ where: { id: userId } });
    if (!current) throw { httpCode: 404, message: "Usuario no encontrado" };

    // Solo se valida lo que cambia, para no bloquear cuentas antiguas.
    const email = data.email?.trim();
    if (email !== undefined && email !== current.email) {
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
        throw { httpCode: 400, message: "El email no es válido" };
      }
      await assertIdentifierFree(email, userId, "El email ya está en uso");
    }
    const username =
      data.username === undefined ? undefined : normalizeUsername(data.username);
    if (username) {
      await assertIdentifierFree(
        username,
        userId,
        "Ese nombre de usuario ya está en uso",
      );
    }

    const imageUrl = await mediaService.localizeOrKeep(data.imageUrl, "users", data.name ?? current.name);

    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(email !== undefined && { email }),
        ...(username !== undefined && { username }),
        ...(imageUrl !== undefined && { imageUrl: imageUrl || null }),
      },
    });
    return toUserResponse(user);
  }

  /** Cambia la contraseña propia y cierra las demás sesiones. */
  async changePassword(
    userId: number,
    sessionId: string,
    currentPassword: string,
    newPassword: string,
  ) {
    assertPassword(newPassword);
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw { httpCode: 404, message: "Usuario no encontrado" };

    const attemptKey = `user:${user.id}`;
    if (accountAttempts.isBlocked(attemptKey)) throw TOO_MANY_ATTEMPTS;
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      accountAttempts.register(attemptKey);
      throw { httpCode: 400, message: "Contraseña actual incorrecta" };
    }
    accountAttempts.clear(attemptKey);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: { password: await bcrypt.hash(newPassword, 10) },
      }),
      prisma.session.deleteMany({
        where: { userId, id: { not: sessionId } },
      }),
    ]);
    return { success: true };
  }
}

export const authService = new AuthService();
