import { createHash } from "crypto";
import { lookup } from "dns";
import https from "https";
import { IncomingMessage } from "http";
import fs from "fs";
import path from "path";
import net from "net";
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { isMediaUrl, mediaBase } from "../utils/mediaLinks";

const prisma = new PrismaClient();
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_OUTPUT_DIMENSION = 2400;
export interface MediaSyncResult {
  checked: number;
  localized: number;
  skipped: number;
  failed: Array<{ type: string; id: number; url: string; error: string }>;
}

type ImageRecord = {
  type: string;
  scope: string;
  name: string;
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

  isLocalUrl(url: string): boolean {
    return isMediaUrl(url);
  }

  private publicUrl(relativePath: string): string {
    return `${mediaBase()}/${relativePath.split(path.sep).map(encodeURIComponent).join("/")}`;
  }

  /** Nombre de carpeta legible: sin tildes ni símbolos, como en Games Database. */
  folderName(name: string): string {
    const safe = name
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^\p{L}\p{N} _.-]/gu, "") // sin paréntesis: romperían url() en CSS
      .replace(/[ _]+/g, "_")
      .slice(0, 80)
      .replace(/^[_.]+|[_.]+$/g, "");
    return safe || "sin_nombre";
  }

  private async write(relativePath: string, content: Buffer): Promise<string> {
    const target = path.join(this.rootPath, relativePath);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.promises.writeFile(target, content, { flag: "wx" });
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
    }
    return this.publicUrl(relativePath);
  }

  private async storeBuffer(buffer: Buffer, folder: string): Promise<string> {
    if (!buffer.length || buffer.length > MAX_SOURCE_BYTES) {
      throw new Error("La imagen está vacía o supera el límite de 15 MB.");
    }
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
        .webp({ quality: 90 })
        .toBuffer();
    } catch {
      throw new Error("El archivo recibido no es una imagen válida.");
    }
    const hash = createHash("sha256").update(output).digest("hex").slice(0, 16);
    return this.write(path.join(folder, `${hash}.webp`), output);
  }

  /** Foto recién elegida, antes de saber a qué ficha pertenecerá. */
  storeUpload(buffer: Buffer, userId: number): Promise<string> {
    return this.storeBuffer(buffer, path.join("_uploads", String(userId)));
  }

  async mirrorExternalUrl(url: string, scope: string, name: string): Promise<string> {
    const trimmed = url.trim();
    if (!trimmed || this.isLocalUrl(trimmed)) return trimmed;
    const folder = path.join(scope, this.folderName(name));

    let current = new URL(trimmed);
    for (let redirect = 0; redirect <= 4; redirect++) {
      this.assertSafeRemoteUrl(current);
      const response = await this.request(current);
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.resume();
        const location = response.headers.location;
        if (!location) throw new Error("La imagen redirige sin indicar un destino.");
        current = new URL(location, current);
        continue;
      }
      if (status !== 200 || !response.headers["content-type"]?.toLowerCase().startsWith("image/")) {
        response.destroy();
        throw new Error(status !== 200 ? `La imagen respondió con HTTP ${status}.` : "La URL no devuelve un tipo de imagen válido.");
      }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of response) {
        length += chunk.length;
        if (length > MAX_SOURCE_BYTES) {
          response.destroy();
          throw new Error("La imagen supera el límite de 15 MB.");
        }
        chunks.push(chunk);
      }
      return this.storeBuffer(Buffer.concat(chunks), folder);
    }
    throw new Error("La imagen tiene demasiadas redirecciones.");
  }

  /** La conexión usa la misma dirección que se ha comprobado, no una segunda consulta DNS. */
  private request(url: URL): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const request = https.get(
        url,
        {
          signal: AbortSignal.timeout(12_000),
          headers: { Accept: "image/webp,image/*", "User-Agent": "MealAgenda/1.0 image-mirror" },
          lookup: (hostname, options: any, callback: any) => {
            lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
              if (error) return callback(error);
              if (!addresses.length || addresses.some(({ address }) => this.isPrivateAddress(address))) {
                return callback(new Error("La imagen no puede apuntar a una red privada o reservada."));
              }
              if (options?.all) return callback(null, addresses);
              callback(null, addresses[0].address, addresses[0].family);
            });
          },
        },
        resolve,
      );
      request.on("error", reject);
    });
  }

  /** Deja la foto en la carpeta de su ficha: copia las subidas y descarga las externas. */
  async localizeOrKeep<T extends string | null | undefined>(url: T, scope: string, name: string): Promise<T> {
    if (!url) return url;
    try {
      if (!this.isLocalUrl(url)) return (await this.mirrorExternalUrl(url, scope, name)) as T;
      const plain = url.split("?")[0];
      const uploaded = plain.match(/\/recipe-images\/_uploads\/\d+\/([0-9a-f]{16}\.webp)$/);
      if (!uploaded) return plain as T;
      const source = path.join(this.rootPath, decodeURIComponent(plain.slice(plain.indexOf("/_uploads/") + 1)));
      return (await this.write(
        path.join(scope, this.folderName(name), uploaded[1]),
        await fs.promises.readFile(source),
      )) as T;
    } catch {
      // Nunca se rompe un guardado por una caída temporal del proveedor externo.
      // El administrador puede reintentarlo desde la sincronización de imágenes.
      return url;
    }
  }

  private assertSafeRemoteUrl(url: URL): void {
    if (url.protocol !== "https:") throw new Error("La imagen externa debe utilizar HTTPS.");
    if (url.username || url.password) throw new Error("La URL de imagen no puede incluir credenciales.");
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    // Una IP escrita a mano no pasa por la resolución DNS.
    if (hostname === "localhost" || hostname.endsWith(".local") || (net.isIP(hostname) && this.isPrivateAddress(hostname))) {
      throw new Error("La imagen no puede apuntar a una dirección local.");
    }
  }

  isPrivateAddress(address: string): boolean {
    if (net.isIPv4(address)) {
      const [a, b] = address.split(".").map(Number);
      return (
        a === 0 || a === 10 || a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
      );
    }
    // Solo direcciones públicas normales (2000::/3): deja fuera ::1, IPv4 mapeadas y redes internas.
    return !/^[23][0-9a-f]{3}:/i.test(address);
  }

  private async imageRecords(): Promise<ImageRecord[]> {
    const [users, recipes, ingredients, ingredientOverrides, products, productOverrides, stores] =
      await Promise.all([
        prisma.user.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, name: true } }),
        prisma.recipe.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, title: true } }),
        prisma.ingredient.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, name: true } }),
        prisma.ingredientUserOverride.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, ingredient: { select: { name: true } } } }),
        prisma.product.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, name: true } }),
        prisma.productUserOverride.findMany({ where: { imageUrl: { not: null } }, select: { id: true, imageUrl: true, product: { select: { name: true } } } }),
        prisma.userStore.findMany({ where: { logoUrl: { not: null } }, select: { id: true, logoUrl: true, name: true } }),
      ]);

    const records: ImageRecord[] = [
      ...users.map((item) => ({ ...item, type: "user", scope: "users", name: item.name, update: (imageUrl: string) => prisma.user.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...recipes.map((item) => ({ ...item, type: "recipe", scope: "recipes", name: item.title, update: (imageUrl: string) => prisma.recipe.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...ingredients.map((item) => ({ ...item, type: "ingredient", scope: "ingredients", name: item.name, update: (imageUrl: string) => prisma.ingredient.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...ingredientOverrides.map((item) => ({ ...item, type: "ingredientOverride", scope: "ingredient-overrides", name: item.ingredient.name, update: (imageUrl: string) => prisma.ingredientUserOverride.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...products.map((item) => ({ ...item, type: "product", scope: "products", name: item.name, update: (imageUrl: string) => prisma.product.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...productOverrides.map((item) => ({ ...item, type: "productOverride", scope: "product-overrides", name: item.product.name, update: (imageUrl: string) => prisma.productUserOverride.update({ where: { id: item.id }, data: { imageUrl } }) })),
      ...stores.map((item) => ({ id: item.id, imageUrl: item.logoUrl, name: item.name, type: "store", scope: "stores", update: (logoUrl: string) => prisma.userStore.update({ where: { id: item.id }, data: { logoUrl } }) })),
    ];
    return records;
  }

  /** Fotos alojadas aquí que puede reutilizar: las propias y las de su hogar. */
  async library(userId: number, search = "", page = 1) {
    const memberships = await prisma.householdMember.findMany({
      where: { household: { members: { some: { userId } } } },
      select: { userId: true },
    });
    const ids = [...new Set([userId, ...memberships.map((member) => member.userId)])];
    const local = { startsWith: `${mediaBase()}/` };
    const [recipes, ingredients, overrides] = await Promise.all([
      prisma.recipe.findMany({
        where: { userId: { in: ids }, status: "ACTIVE", imageUrl: local },
        select: { imageUrl: true, title: true, userId: true },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.ingredient.findMany({
        where: { createdByUserId: { in: ids }, imageUrl: local },
        select: { imageUrl: true, name: true, createdByUserId: true },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.ingredientUserOverride.findMany({
        where: { userId: { in: ids }, imageUrl: local },
        select: { imageUrl: true, userId: true, ingredient: { select: { name: true } } },
      }),
    ]);

    // El nombre del archivo es el hash del contenido: la misma foto sale una vez.
    const found = new Map<string, { url: string; name: string; mine: boolean }>();
    const add = (url: string | null, name: string, owner: number | null) => {
      if (!url) return;
      const key = url.split("?")[0].split("/").pop()!;
      const known = found.get(key);
      if (!known) found.set(key, { url, name, mine: owner === userId });
      else if (owner === userId) known.mine = true;
    };
    for (const item of recipes) add(item.imageUrl, item.title, item.userId);
    for (const item of ingredients) add(item.imageUrl, item.name, item.createdByUserId);
    for (const item of overrides) add(item.imageUrl, item.ingredient.name, item.userId);
    for (const id of ids) {
      const folder = path.join(this.rootPath, "_uploads", String(id));
      const files = await fs.promises.readdir(folder).catch(() => [] as string[]);
      for (const file of files) add(this.publicUrl(path.join("_uploads", String(id), file)), "", id);
    }

    const needle = this.folderName(search).toLowerCase();
    const all = [...found.values()].filter(
      (item) => !search.trim() || this.folderName(item.name).toLowerCase().includes(needle),
    );
    const size = 40;
    const start = (Math.max(Math.trunc(page) || 1, 1) - 1) * size;
    return { items: all.slice(start, start + size), total: all.length };
  }

  /** Enlaces externos en uso, agrupados. No hace ninguna petición a sus dominios. */
  async externalInventory() {
    const groups = new Map<string, Array<{ type: string; id: number; name: string }>>();
    for (const record of await this.imageRecords()) {
      const url = record.imageUrl?.trim();
      if (!url || this.isLocalUrl(url) || !/^https?:\/\//i.test(url)) continue;
      const uses = groups.get(url) ?? [];
      uses.push({ type: record.type, id: record.id, name: record.name });
      groups.set(url, uses);
    }
    return [...groups].map(([url, uses]) => ({ url, uses }));
  }

  /** Solo descarga direcciones que ya están en el inventario, nunca una cualquiera. */
  async migrate(urls: string[]) {
    const records = await this.imageRecords();
    const results: Array<{ url: string; result: string; error?: string }> = [];
    for (const url of urls) {
      const uses = records.filter((record) => record.imageUrl?.trim() === url && !this.isLocalUrl(url));
      if (uses.length === 0) {
        results.push({ url, result: "not_found" });
        continue;
      }
      try {
        const stored = await this.mirrorExternalUrl(url, uses[0].scope, uses[0].name);
        for (const record of uses) await record.update(stored);
        results.push({ url, result: "migrated" });
      } catch (error) {
        results.push({ url, result: "failed", error: error instanceof Error ? error.message : "Error desconocido" });
      }
    }
    return { results };
  }

  async syncDatabaseImages(): Promise<MediaSyncResult> {
    const records = await this.imageRecords();
    const result: MediaSyncResult = { checked: records.length, localized: 0, skipped: 0, failed: [] };
    for (const record of records) {
      const original = record.imageUrl?.trim();
      if (!original || this.isLocalUrl(original)) {
        result.skipped++;
        continue;
      }
      try {
        const localUrl = await this.mirrorExternalUrl(original, record.scope, record.name);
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
