/** Clave de firma de las sesiones. Sin ella la API no debe funcionar. */
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret || secret === "default-secret") {
    throw new Error(
      "JWT_SECRET no está configurado. Define una clave privada antes de arrancar.",
    );
  }
  return secret;
}
