const WINDOW_MS = 5 * 60 * 1000;
const MAX_KEYS = 10_000;

/** Cuenta intentos por clave en una ventana de cinco minutos, en memoria. */
export class AttemptLimiter {
  private readonly attempts = new Map<string, { count: number; until: number }>();

  constructor(private readonly limit: number) {}

  isBlocked(key: string, now = Date.now()): boolean {
    const entry = this.attempts.get(key);
    return !!entry && entry.until > now && entry.count >= this.limit;
  }

  register(key: string, now = Date.now()): void {
    const entry = this.attempts.get(key);
    if (entry && entry.until > now) {
      entry.count += 1;
      return;
    }
    if (this.attempts.size >= MAX_KEYS) this.prune(now);
    this.attempts.set(key, { count: 1, until: now + WINDOW_MS });
  }

  clear(key: string): void {
    this.attempts.delete(key);
  }

  reset(): void {
    this.attempts.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.attempts) {
      if (entry.until <= now) this.attempts.delete(key);
    }
    // Si aun así no cabe, se descarta la más antigua.
    if (this.attempts.size >= MAX_KEYS) {
      const oldest = this.attempts.keys().next().value;
      if (oldest !== undefined) this.attempts.delete(oldest);
    }
  }
}

/** Contraseñas fallidas por cuenta. */
export const accountAttempts = new AttemptLimiter(10);
/** Contraseñas fallidas y registros por dirección. */
export const addressAttempts = new AttemptLimiter(50);
