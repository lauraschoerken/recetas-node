import jwt, { JwtPayload, SignOptions } from "jsonwebtoken";

export const DEFAULT_JWT_EXPIRES_IN = "7d";

export interface AuthTokenPayload extends JwtPayload {
  userId: number;
  role?: string;
}

export function getJwtExpiresIn(): SignOptions["expiresIn"] {
  return (process.env.JWT_EXPIRES_IN?.trim() ||
    DEFAULT_JWT_EXPIRES_IN) as SignOptions["expiresIn"];
}

export function signAuthToken(userId: number, role: string): string {
  return jwt.sign(
    { userId, role },
    process.env.JWT_SECRET || "default-secret",
    { expiresIn: getJwtExpiresIn() },
  );
}

export function verifyAuthToken(token: string): AuthTokenPayload {
  return jwt.verify(
    token,
    process.env.JWT_SECRET || "default-secret",
  ) as AuthTokenPayload;
}
