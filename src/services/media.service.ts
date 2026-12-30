import { createHash } from "crypto";
import { promises as dns } from "dns";
import fs from "fs";
import path from "path";
import net from "net";
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";

const prisma = new PrismaClient();
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_OUTPUT_DIMENSION = 2400;
const ALLOWED_SCOPES = new Set([
  "users",
  "recipes",
  "ingredients",
  "ingredient-overrides",
  "products",
  "product-overrides",
  "misc",
]);

export interface MediaSyncResult {
  checked: number;
  localized: number;
  skipped: number;
  failed: Array<{ type: string; id: number; url: string; error: string }>;
}

type ImageRecord = {
  type: string;
  scope: string;
  id: number;
  imageUrl: string | null;
  update: (url: string) => Promise<unknown>;
};

export class MediaService {
  readonly rootPath = path.resolve(
    process.env.RECIPE_IMAGES_PATH || path.join(process.cwd(), "recipe-images"),
  );

  constructor() {
    fs.mkdirSync(this.rootPath, { recursive: true });
  }

  normalizeScope(scope?: string): string {
    return scope && ALLOWED_SCOPES.has(scope) ? scope : "misc";
  }

  isLocalUrl(url: string): boolean {
    if (url.startsWith("/recipe-images/")) return true;
    const configuredBase = process.env.MEDIA_PUBLIC_BASE_URL?.replace(/\/$/, "");
    return Boolean(configuredBase && url.startsWith(`${configuredBase}/`));
  }

  private publicUrl(relativePath: string): string {
    const base = (process.env.MEDIA_PUBLIC_BASE_URL || "/recipe-images").replace(/\/$/, "");
    return `${base}/${relativePath.split(path.sep).map(encodeURIComponent).join("/")}`;
  }

  async storeBuffer(buffer: Buffer, scope?: string): Promise<string> {
    if (!buffer.length || buffer.length > MAX_SOURCE_BYTES) {
      throw new Error("La imagen está vacía o supera el límite de 15 MB.");
    }

    const normalizedScope = this.normalizeScope(scope);
    let output: Buffer;
    try {
      output = await sharp(buffer, { limitInputPixels: 40_000_000, failOn: "error" })
        .rotate()
        .resize({
          width: MAX_OUTPUT_DIMENSION,
          height: MAX_OUTPUT_DIMENSION,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 84, effort: 4 })
        .toBuffer();
    } catch {
      throw new Error("El archivo recibido no es una imagen válida.");
    }

    const hash = createHash("sha256").update(output).digest("hex");
    const shard = hash.slice(0, 2);
    const relativePath = path.join(normalizedScope, shard, `${hash}.webp`);
    const target = path.join(this.rootPath, relativePath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.promises.writeFile(target, output, { flag: "wx" });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
    return this.publicUrl(relativePath);
  }

  async mirrorExternalUrl(url: string, scope?: string): Promise<string> {
    const trimmed = url.trim();
    if (!trimmed || this.isLocalUrl(trimmed)) return trimmed;

    let current = new URL(trimmed);
    for (let redirect = 0; redirect <= 4; redirect++) {
      await this.assertSafeRemoteUrl(current);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12_000);
      let response: Response;
      try {
        response = await fetch(current, {
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Accept: "image/avif,image/webp,image/*,*/*;q=0.8",
            "User-Agent": "MealAgenda/1.0 image-mirror",
          },
        });
      } finally {
        clearTimeout(timeout);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error("La imagen redirige sin indicar un destino.");
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) throw new Error(`La imagen respondió con HTTP ${response.status}.`);
      const contentType = response.headers.get("content-type")?.toLowerCase() || "";
      if (!contentType.startsWith("image/")) {
        throw new Error("La URL no devuelve un tipo de imagen válido.");
      }
      const declaredLength = Number(response.headers.get("content-length") || 0);
      if (declaredLength > MAX_SOURCE_BYTES) throw new Error("La imagen supera el límite de 15 MB.");
      if (!response.body) throw new Error("La imagen no contiene datos.");

      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let length = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_SOURCE_BYTES) {
          await reader.cancel();
          throw new Error("La imagen supera el límite de 15 MB.");
        }
        chunks.push(Buffer.from(value));
      }
      return this.storeBuffer(Buffer.concat(chunks), scope);
    }
    throw new Error("La imagen tiene demasiadas redirecciones.");
  }

  async localizeOrKeep<T extends string | null | undefined>(url: T, scope?: string): Promise<T> {
    if (!url || this.isLocalUrl(url)) return url;
    try {
      return await this.mirrorExternalUrl(url, scope) as T;
    } catch {
      // Nunca se rompe un guardado por una caída temporal del proveedor externo.
      // El administrador puede reintentarlo desde la sincronización de imágenes.
      return url;
    }
  }

  private async assertSafeRemoteUrl(url: URL): Promise<void> {
    if (url.protocol !== "https:") {
      throw new Error("La imagen externa debe utilizar HTTPS.");
    }
    if (url.username || url.password) throw new Error("La URL de imagen no puede incluir credenciales.");
    const hostname = url.hostname.toLowerCase();
    if (hostname === "localhost" || hostname.endsWith(".local")) {
      throw new Error("La imagen no puede apuntar a una dirección local.");
    }
    const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => this.isPrivateAddress(address))) {
      throw new Error("La imagen no puede apuntar a una red privada o reservada.");
    }
  }

  private isPrivateAddress(address: string): boolean {
    if (net.isIPv4(address)) {
      const [a, b] = address.split(".").map(Number);
      return (
        a === 0 || a === 10 || a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        a >= 224
      );
    }
    const normalized = address.toLowerCase();
    return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") ||
      normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
      normalized.startsWith("fea") || normalized.startsWith("feb");
  }

  async syncDatabaseImages(): Promise<MediaSyncResult> {
    const [users, recipes, ingredients, ingredientOverrides, products, productOverrides] =
      await Promise.all([
        prisma.user.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
        prisma.recipe.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
        prisma.ingredient.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
        prisma.ingredientUserOverride.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
        prisma.product.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
        prisma.productUserOverride.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true } }),
      ]);

    const records: ImageRecord[] = [
      ...users.map((item) => ({ ...item, type: "user", scope: "users", update: (imageUrl: string) => prisma.user.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...recipes.map((item) => ({ ...item, type: "recipe", scope: "recipes", update: (imageUrl: string) => prisma.recipe.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...ingredients.map((item) => ({ ...item, type: "ingredient", scope: "ingredients", update: (imageUrl: string) => prisma.ingredient.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...ingredientOverrides.map((item) => ({ ...item, type: "ingredientOverride", scope: "ingredient-overrides", update: (imageUrl: string) => prisma.ingredientUserOverride.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...products.map((item) => ({ ...item, type: "product", scope: "products", update: (imageUrl: string) => prisma.product.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...productOverrides.map((item) => ({ ...item, type: "productOverride", scope: "product-overrides", update: (imageUrl: string) => prisma.productUserOverride.update({ where: { id: item.id }, data: { imageUrl } }) })),
    ];

    const result: MediaSyncResult = { checked: records.length, localized: 0, skipped: 0, failed: [] };
    for (const record of records) {
      const original = record.imageUrl?.trim();
      if (!original || this.isLocalUrl(original)) {
        result.skipped++;
        continue;
      }
      try {
        const localUrl = await this.mirrorExternalUrl(original, record.scope);
        await record.update(localUrl);
        result.localized++;
      } catch (error) {
        result.failed.push({
          type: record.type,
          id: record.id,
          url: original,
          error: error instanceof Error ? error.message : "Error desconocido",
        });
      }
    }
    return result;
  }
}

export const mediaService = new MediaService();
