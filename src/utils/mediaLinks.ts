import { createHmac, timingSafeEqual } from "crypto";
import { getJwtSecret } from "./jwtSecret";

/** Las fotos se piden desde <img>, sin cabecera de sesión: el permiso va en el enlace. */
const DAY = 86_400;

export function mediaBase(): string {
  return (process.env.MEDIA_PUBLIC_BASE_URL || "/recipe-images").replace(/\/$/, "");
}

export function isMediaUrl(value: string): boolean {
  return value.startsWith("/recipe-images/") || value.startsWith(`${mediaBase()}/`);
}

function signature(path: string, expires: number): string {
  const key = createHmac("sha256", getJwtSecret()).update("recipe-images").digest();
  return createHmac("sha256", key).update(`${path}\n${expires}`).digest("base64url").slice(0, 27);
}

/** Caduca entre uno y dos días después; el mismo durante el día, para que el navegador lo cachee. */
export function signMediaUrl(url: string): string {
  const path = url.split("?")[0];
  const expires = (Math.floor(Date.now() / 1000 / DAY) + 2) * DAY;
  const relative = decodeURIComponent(path.slice(path.indexOf("/recipe-images/") + "/recipe-images/".length));
  return `${path}?exp=${expires}&sig=${signature(relative, expires)}`;
}

export function validSignature(relative: string, expires: unknown, sig: unknown): boolean {
  const limit = Number(expires);
  if (typeof sig !== "string" || !Number.isFinite(limit) || limit < Date.now() / 1000) return false;
  const expected = Buffer.from(signature(relative, limit));
  const received = Buffer.from(sig);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** Para `app.set("json replacer")`: toda ruta de foto sale firmada. */
export function signingReplacer(_key: string, value: unknown): unknown {
  return typeof value === "string" && isMediaUrl(value) ? signMediaUrl(value) : value;
}

/**
 * Quita la firma de las rutas que vuelven al guardar. Una ruta sin firma válida
 * se rechaza: si no, bastaría con escribirla para obtener un enlace a ella.
 * Las importaciones aceptan enlaces caducados de una exportación propia.
 */
export function unsignMediaUrls(value: unknown, strict: boolean): unknown {
  if (typeof value === "string") {
    if (!isMediaUrl(value)) return value;
    const [path, query = ""] = value.split("?");
    const params = new URLSearchParams(query);
    const relative = decodeURIComponent(path.slice(path.indexOf("/recipe-images/") + "/recipe-images/".length));
    if (strict && !validSignature(relative, params.get("exp"), params.get("sig"))) {
      throw { httpCode: 400, message: "El enlace de la foto ha caducado o no es válido. Vuelve a abrir la página." };
    }
    return path;
  }
  if (Array.isArray(value)) return value.map((item) => unsignMediaUrls(item, strict));
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      (value as Record<string, unknown>)[key] = unsignMediaUrls(item, strict);
    }
  }
  return value;
}
