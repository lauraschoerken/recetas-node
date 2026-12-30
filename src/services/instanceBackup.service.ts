import { execFile } from "child_process";
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { mediaService } from "./media.service";

/**
 * Copia de toda la instancia (base de datos y fotos) en BACKUP_PATH. Sin esa
 * variable no hay destino y la función queda desactivada. Ver BACKUPS.md.
 */
const HOUR_UTC = 3;
const KEEP = 14;
const STALE_LOCK_MS = 6 * 3_600_000;
const NAME = /^mealagenda-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

type Status = {
  lastRun?: { at: string; ok: boolean; message?: string; durationMs: number; bytes?: number };
  lastSuccess?: string;
};

/** La contraseña viaja por variable de entorno, no en la lista de procesos. */
async function pgDump(file: string): Promise<void> {
  const url = new URL(process.env.DATABASE_URL ?? "");
  const password = decodeURIComponent(url.password);
  url.password = "";
  url.search = "";
  await promisify(execFile)(
    process.env.PG_DUMP_PATH || "pg_dump",
    ["--format=custom", `--file=${file}`, `--dbname=${url.toString()}`],
    { env: { ...process.env, PGPASSWORD: password }, timeout: 3_600_000 },
  );
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function listFiles(folder: string, prefix = ""): Promise<string[]> {
  const entries = await fs.promises.readdir(path.join(folder, prefix), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(folder, relative) : Promise.resolve([relative]);
    }),
  );
  return nested.flat();
}

/** Devuelve lo que falta o ha cambiado; vacío significa íntegra. */
export async function verifyBackup(folder: string): Promise<string[]> {
  const manifest = JSON.parse(await fs.promises.readFile(path.join(folder, "manifest.json"), "utf8"));
  const problems: string[] = [];
  for (const item of manifest.files as Array<{ path: string; sha256: string }>) {
    const file = path.join(folder, item.path);
    if (!fs.existsSync(file)) problems.push(`${item.path}: falta`);
    else if ((await sha256(file)) !== item.sha256) problems.push(`${item.path}: no coincide`);
  }
  return problems;
}

export class InstanceBackupService {
  constructor(
    private readonly base = process.env.BACKUP_PATH ?? "",
    private readonly mediaRoot = mediaService.rootPath,
    private readonly dump = pgDump,
  ) {}

  private file(name: string) {
    return path.join(this.base, name);
  }

  private async read<T>(name: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await fs.promises.readFile(this.file(name), "utf8"));
    } catch {
      return fallback;
    }
  }

  private get available() {
    return !!this.base && fs.existsSync(this.base);
  }

  async status() {
    const settings = this.available ? await this.read("settings.json", { enabled: false }) : { enabled: false };
    const state = this.available ? await this.read<Status>("status.json", {}) : {};
    const count = this.available
      ? (await fs.promises.readdir(this.base)).filter((name) => NAME.test(name)).length
      : 0;
    return {
      available: this.available,
      enabled: settings.enabled,
      running: this.available && (await this.lockState()) === "held",
      hourUtc: HOUR_UTC,
      keep: KEEP,
      copies: count,
      ...state,
    };
  }

  private requireDestination() {
    if (!this.available) {
      throw { httpCode: 409, message: "No hay destino de copias: monta un volumen y define BACKUP_PATH" };
    }
  }

  async setEnabled(enabled: boolean) {
    this.requireDestination();
    await fs.promises.writeFile(this.file("settings.json"), JSON.stringify({ enabled }));
    return this.status();
  }

  /** Lo llama el servidor cada minuto: un intento al día a partir de las 03:00 UTC. */
  async tick(now = new Date()) {
    const status = await this.status();
    const today = now.toISOString().slice(0, 10);
    if (!status.enabled || status.running || now.getUTCHours() < HOUR_UTC) return;
    if (status.lastRun?.at.startsWith(today)) return;
    await this.run(now).catch((error) => console.error("Copia de seguridad fallida:", error.message));
  }

  /** Un bloqueo antiguo es el resto de una copia cortada por un reinicio. */
  private async lockState(): Promise<"free" | "held" | "stale"> {
    const stat = await fs.promises.stat(this.file(".lock")).catch(() => null);
    if (!stat) return "free";
    return Date.now() - stat.mtimeMs > STALE_LOCK_MS ? "stale" : "held";
  }

  private async clearInterrupted() {
    for (const name of await fs.promises.readdir(this.base)) {
      if (name === ".lock" || name.startsWith(".staging-")) {
        await fs.promises.rm(this.file(name), { recursive: true, force: true });
      }
    }
  }

  private async lock() {
    const file = this.file(".lock");
    if ((await this.lockState()) === "stale") await this.clearInterrupted();
    try {
      // Exclusivo en el volumen: vale también entre varias réplicas.
      await fs.promises.writeFile(file, String(process.pid), { flag: "wx" });
    } catch {
      throw { httpCode: 409, message: "Ya hay una copia en curso" };
    }
  }

  async run(now = new Date()) {
    this.requireDestination();
    await this.lock();
    const stamp = now.toISOString().slice(0, 19).replace(/:/g, "-") + "Z";
    const staging = this.file(`.staging-${stamp}`);
    const started = Date.now();
    const previous = await this.read<Status>("status.json", {});
    const save = (state: Status) => fs.promises.writeFile(this.file("status.json"), JSON.stringify(state));
    try {
      await fs.promises.mkdir(path.join(staging, "media"), { recursive: true });
      await this.dump(path.join(staging, "database.dump"));
      await fs.promises.cp(this.mediaRoot, path.join(staging, "media"), {
        recursive: true,
        filter: (source) => path.basename(source) !== "_proxy_cache",
      });
      let bytes = 0;
      const files = [];
      for (const relative of await listFiles(staging)) {
        const file = path.join(staging, relative);
        const size = (await fs.promises.stat(file)).size;
        if (relative === "database.dump" && size === 0) throw new Error("El volcado de la base ha salido vacío");
        bytes += size;
        files.push({ path: relative, size, sha256: await sha256(file) });
      }
      const version = require("../../package.json").version;
      await fs.promises.writeFile(
        path.join(staging, "manifest.json"),
        JSON.stringify({ createdAt: now.toISOString(), appVersion: version, files }, null, 2),
      );
      await fs.promises.rename(staging, this.file(`mealagenda-${stamp}`));
      await save({
        lastRun: { at: now.toISOString(), ok: true, durationMs: Date.now() - started, bytes },
        lastSuccess: now.toISOString(),
      });
      await this.prune();
    } catch (error) {
      await fs.promises.rm(staging, { recursive: true, force: true });
      const message = error instanceof Error ? error.message : "Error desconocido";
      await save({ ...previous, lastRun: { at: now.toISOString(), ok: false, message, durationMs: Date.now() - started } });
      throw error;
    } finally {
      await fs.promises.rm(this.file(".lock"), { force: true });
    }
  }

  /** Solo tras una copia buena, y solo carpetas propias. */
  private async prune() {
    const own = (await fs.promises.readdir(this.base)).filter((name) => NAME.test(name)).sort();
    for (const name of own.slice(0, -KEEP)) {
      await fs.promises.rm(this.file(name), { recursive: true, force: true });
    }
  }
}

export const instanceBackupService = new InstanceBackupService();
