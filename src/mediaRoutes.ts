import { Express, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import sharp from "sharp";
import { authMiddleware, AuthRequest } from "./middlewares";
import { mediaService } from "./services/media.service";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
});

export function registerMediaRoutes(app: Express) {
  app.post(
    "/api/media/upload",
    authMiddleware,
    upload.single("image"),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.file) return res.status(400).json({ error: "Falta el archivo de imagen." });
        const url = await mediaService.storeBuffer(req.file.buffer, String(req.body?.scope || "misc"));
        return res.status(201).json({ url });
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : "No se pudo guardar la imagen." });
      }
    },
  );

  app.get("/recipe-images/*", async (req: Request, res: Response) => {
    try {
      const relative = String(req.params[0] || "").replace(/\\/g, "/");
      if (!relative || relative.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
        return res.status(400).end();
      }
      const root = mediaService.rootPath;
      const source = path.resolve(root, relative);
      if (!source.startsWith(root + path.sep) || !fs.existsSync(source)) return res.status(404).end();

      const width = Math.min(Math.max(Number(req.query.w) || 0, 0), 2400);
      const height = Math.min(Math.max(Number(req.query.h) || 0, 0), 2400);
      const stat = await fs.promises.stat(source);
      const etag = `\"${stat.mtimeMs}-${stat.size}-${width}-${height}\"`;
      res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=604800");
      res.setHeader("ETag", etag);
      if (req.headers["if-none-match"] === etag) return res.status(304).end();

      if (!width && !height) return res.type("image/webp").sendFile(source);
      const cacheRelative = path.join(
        "_proxy_cache",
        path.dirname(relative),
        `${path.basename(relative, path.extname(relative))}_${Math.floor(stat.mtimeMs)}_${width}x${height}.webp`,
      );
      const cachePath = path.resolve(root, cacheRelative);
      if (cachePath.startsWith(root + path.sep) && fs.existsSync(cachePath)) {
        return res.type("image/webp").sendFile(cachePath);
      }
      const output = await sharp(source)
        .resize({ width: width || undefined, height: height || undefined, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      if (cachePath.startsWith(root + path.sep)) {
        await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
        await fs.promises.writeFile(cachePath, output).catch(() => undefined);
      }
      return res.type("image/webp").send(output);
    } catch {
      return res.status(404).end();
    }
  });
}
