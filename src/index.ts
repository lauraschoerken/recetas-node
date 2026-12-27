import "reflect-metadata";
import dotenv from "dotenv";
import { createApp } from "./app";
import { ensureAdminUser } from "./utils/ensureAdminUser";
import { getJwtSecret } from "./utils/jwtSecret";

dotenv.config();

const PORT = process.env.PORT || 3001;

async function start(): Promise<void> {
  getJwtSecret();
  await ensureAdminUser();
  createApp().listen(PORT, () => {
    console.log(`Servidor corriendo en http://localhost:${PORT}`);
    console.log(`Swagger docs en http://localhost:${PORT}/api-docs`);
  });
}

start().catch((error) => {
  console.error("No se pudo arrancar el servidor:", error);
  process.exit(1);
});
