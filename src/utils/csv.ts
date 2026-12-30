/**
 * Una hoja de cálculo ejecuta como fórmula lo que empieza por =, +, -, @ o un
 * tabulador. Se antepone un apóstrofo, que la importación retira.
 */
const RISKY = /^'*[=+\-@\t\r]/;

export const guardFormula = (value: string) => (RISKY.test(value) ? `'${value}` : value);

export const unguardFormula = (value: string) =>
  value.startsWith("'") && RISKY.test(value.slice(1)) ? value.slice(1) : value;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = typeof value === "string" ? guardFormula(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
