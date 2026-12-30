import "reflect-metadata";
import dotenv from "dotenv";
import { createApp } from "./app";
import { auditService } from "./services/audit.service";
import { ensureAdminUser } from "./utils/ensureAdminUser";
import { getJwtSecret } from "./utils/jwtSecret";

dotenv.config();

const PORT = process.env.PORT || 3001;

async function start(): Promise<void> {
  getJwtSecret();
  await ensureAdminUser();
  await auditService.purge();
  createApp().listen(PORT, () => {
    console.log(`Servidor corriendo en http://localhost:${PORT}`);
    console.log(`Swagger docs en http://localhost:${PORT}/api-docs`);
  });
}

start().catch((error) => {
  console.error("No se pudo arrancar el servidor:", error);
  process.exit(1);
});
