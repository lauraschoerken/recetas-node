import { Request } from "express";

/** Dirección de quien llama, teniendo en cuenta los proxies de delante. */
export function getClientAddress(req: Request): string {
  const header = (name: string) => {
    const value = req.headers[name];
    return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
  };
  return (
    header("cf-connecting-ip") ??
    header("x-real-ip") ??
    req.socket.remoteAddress ??
    "desconocida"
  );
}
