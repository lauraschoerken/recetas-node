import { createHash } from "node:crypto";
import { ManualWeekPlanPatch } from "../domain";

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const instantPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?([zZ]|[+-]\d{2}:\d{2})?$/;
const macros = ["manualCalories", "manualProtein", "manualCarbs", "manualFat", "manualFiber"] as const;

function badRequest(message: string): never {
  throw { httpCode: 400, message };
}

export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !dayPattern.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function weekPlanDay(value: unknown): Date {
  if (!isCalendarDay(value)) badRequest("plannedDate debe ser una fecha válida YYYY-MM-DD");
  return new Date(`${value}T12:00:00.000Z`);
}

export function weekPlanBoundary(value: unknown, end: boolean): Date {
  if (isCalendarDay(value)) {
    return new Date(`${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  }
  const match = typeof value === "string" ? instantPattern.exec(value) : null;
  if (!match || !isCalendarDay(match[1])) badRequest("El rango debe usar fechas válidas o timestamps ISO");
  const date = new Date(match[2] ? match[0] : `${match[0]}Z`);
  if (!Number.isFinite(date.getTime())) badRequest("El rango debe usar timestamps ISO válidos");
  return date;
}

export function validMealTime(value: unknown): boolean {
  return value == null || (typeof value === "string" && timePattern.test(value));
}

export function readManualPatch(value: unknown): { version: number; changes: ManualWeekPlanPatch } {
  if (!value || typeof value !== "object" || Array.isArray(value)) badRequest("Se requiere un objeto JSON");
  const { version, ...body } = value as Record<string, unknown>;
  if (version === undefined) throw { httpCode: 428, message: "Se requiere version" };
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
    badRequest("version debe ser un entero positivo");
  }
  const changes: ManualWeekPlanPatch = {};
  for (const [field, input] of Object.entries(body)) {
    if (field === "plannedDate") changes.plannedDate = weekPlanDay(input);
    else if (field === "mealTime") {
      if (!validMealTime(input)) badRequest("mealTime debe ser HH:mm o null");
      changes.mealTime = input as string | null;
    } else if (field === "manualTitle") {
      if (typeof input !== "string" || !input.trim()) badRequest("manualTitle debe ser un texto no vacío");
      changes.manualTitle = input.trim();
    } else if (field === "manualNotes") {
      if (input !== null && typeof input !== "string") badRequest("manualNotes debe ser texto o null");
      changes.manualNotes = input;
    } else if (field === "consumed") {
      if (typeof input !== "boolean") badRequest("consumed debe ser booleano");
      changes.consumed = input;
    } else if (macros.some((name) => name === field)) {
      if (input !== null && (typeof input !== "number" || !Number.isFinite(input) || input < 0)) {
        badRequest(`${field} debe ser un número mayor o igual que 0, o null`);
      }
      changes[field as typeof macros[number]] = input;
    } else badRequest(`Campo no editable: ${field}`);
  }
  if (Object.keys(changes).length === 0) badRequest("Se requiere al menos un campo editable");
  return { version, changes };
}

export function readWeekPlanIdempotencyKey(raw: string | string[] | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw)) {
    badRequest("Idempotency-Key debe tener entre 1 y 128 caracteres válidos");
  }
  return raw;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function weekPlanFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
