import { Express, NextFunction, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import sharp from "sharp";
import { authMiddleware, AuthRequest } from "./middlewares";
import { mediaService } from "./services/media.service";
import { signingReplacer, unsignMediaUrls, validSignature } from "./utils/mediaLinks";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
});

const MAX_DIMENSION = 2560;
const MAX_CACHED_SIZES = 8;
const RESIZE_SLOTS = 2;
// Va en el nombre de la caché y en el ETag: al cambiar de calidad no se reutiliza lo anterior.
const CACHE_VERSION = "webp-v1-q90";
let resizing = 0;

async function freeSlot(): Promise<boolean> {
  for (let waited = 0; resizing >= RESIZE_SLOTS && waited < 2000; waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (resizing >= RESIZE_SLOTS) return false;
  resizing++;
  return true;
}

async function thumbnail(source: string, relative: string, width: number, height: number): Promise<string | null> {
  const stat = await fs.promises.stat(source);
  const folder = path.join(mediaService.rootPath, "_proxy_cache", path.dirname(relative));
  const prefix = `${path.basename(relative, path.extname(relative))}_${CACHE_VERSION}_`;
  const target = path.join(folder, `${prefix}${Math.floor(stat.mtimeMs)}_${stat.size}_${width}x${height}.webp`);
  if (fs.existsSync(target)) return target;
  if (!(await freeSlot())) return null;
  try {
    const output = await sharp(source)
      .resize({ width: width || undefined, height: height || undefined, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer();
    await fs.promises.mkdir(folder, { recursive: true });
    await fs.promises.writeFile(target, output);
    const older = (await fs.promises.readdir(folder))
      .filter((file) => file.startsWith(prefix) && file !== path.basename(target));
    const dated = await Promise.all(
      older.map(async (file) => ({ file, time: (await fs.promises.stat(path.join(folder, file))).mtimeMs })),
    );
    for (const { file } of dated.sort((a, b) => b.time - a.time).slice(MAX_CACHED_SIZES - 1)) {
      await fs.promises.rm(path.join(folder, file), { force: true });
    }
    return target;
  } finally {
    resizing--;
  }
}

export function registerMediaRoutes(app: Express) {
  app.set("json replacer", signingReplacer);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      req.body = unsignMediaUrls(req.body, !/import|backup/i.test(req.path));
      next();
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/media/upload",
    authMiddleware,
    upload.single("image"),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.file) return res.status(400).json({ error: "Falta el archivo de imagen." });
        const url = await mediaService.storeUpload(req.file.buffer, req.userId!);
        return res.status(201).json({ url });
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "No se pudo guardar la imagen." });
      }
    },
  );

  app.get("/api/media/library", authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      const search = String(req.query.q ?? "");
      return res.json(await mediaService.library(req.userId!, search, Number(req.query.page)));
    } catch {
      return res.status(500).json({ error: "No se pudieron cargar las imágenes." });
    }
  });

  app.get("/recipe-images/*", async (req: Request, res: Response) => {
    try {
      const relative = String(req.params[0] || "").replace(/\\/g, "/");
      if (!validSignature(relative, req.query.exp, req.query.sig)) return res.status(403).end();
      const root = mediaService.rootPath;
      const source = path.resolve(root, relative);
      if (!source.startsWith(root + path.sep) || !fs.existsSync(source)) return res.status(404).end();

      const clamp = (value: unknown) => Math.min(Math.max(Math.trunc(Number(value)) || 0, 0), MAX_DIMENSION);
      const width = clamp(req.query.w);
      const height = clamp(req.query.h);
      const stat = await fs.promises.stat(source);
      const etag = `"${CACHE_VERSION}-${stat.mtimeMs}-${stat.size}-${width}-${height}"`;
      res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=604800");
      res.setHeader("ETag", etag);
      if (req.headers["if-none-match"] === etag) return res.status(304).end();

      const file = width || height ? await thumbnail(source, relative, width, height) : source;
      // Con la cola llena sale el original, sin que el navegador lo guarde como miniatura.
      if (!file) {
        res.setHeader("Cache-Control", "no-store");
        res.removeHeader("ETag");
      }
      return res.type("image/webp").sendFile(file ?? source);
    } catch {
      return res.status(404).end();
    }
  });
}
