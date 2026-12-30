/** Selección de una acción en lote: entre 1 y 100 ids distintos. */
export function parseBulkIds(value: unknown): number[] {
  const ids = Array.isArray(value) ? [...new Set(value)] : [];
  if (ids.length === 0 || ids.length > 100 || !ids.every((id) => Number.isInteger(id) && (id as number) > 0)) {
    throw { httpCode: 400, message: "Selecciona entre 1 y 100 elementos" };
  }
  return ids as number[];
}
