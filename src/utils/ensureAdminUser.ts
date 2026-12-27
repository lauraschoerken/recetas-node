import { PrismaClient } from "@prisma/client";
import bcrypt from "bcrypt";

const prisma = new PrismaClient();

/**
 * Crea el usuario admin al arrancar el servidor si no existe todavía.
 * Necesita ADMIN_EMAIL y ADMIN_PASSWORD; ADMIN_NAME es opcional.
 * No hay credenciales por defecto: sin esas variables no se crea ninguna cuenta.
 */
export async function ensureAdminUser(): Promise<void> {
  const email = process.env.ADMIN_EMAIL?.trim();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME || "Admin";

  if (!email || !password) {
    console.warn(
      "[admin] ADMIN_EMAIL y ADMIN_PASSWORD no están definidos: no se crea ningún admin.",
    );
    return;
  }

  const existing = await prisma.user.findUnique({ where: { email } });

  if (existing) {
    // Ya existe — asegurar que tiene rol ADMIN por si acaso
    if (existing.role !== "ADMIN") {
      await prisma.user.update({ where: { email }, data: { role: "ADMIN" } });
      console.log("[admin] Usuario admin promovido a ADMIN.");
    } else {
      console.log("[admin] El usuario admin ya existe.");
    }
    return;
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  await prisma.user.create({
    data: { email, name, password: hashedPassword, role: "ADMIN" },
  });
  console.log("[admin] Usuario admin creado.");
}
