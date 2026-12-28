/**
 * Demo-friendly exponential backoff schedule per 5-attempt cycle:
 * Attempt 1 fails -> +3s
 * Attempt 2 fails -> +8s
 * Attempt 3 fails -> +20s
 * Attempt 4 fails -> +45s
 * Attempt 5 fails -> dead_letter
 *
 * Cumulative base time before dead_letter: 76s (~61-91s with +-20% jitter).
 */
export const RETRY_CYCLE_SIZE = 5;

export const BACKOFF_DELAYS_MS = [3_000, 8_000, 20_000, 45_000] as const;

export const JITTER_MIN_FACTOR = 0.8;
export const JITTER_MAX_FACTOR = 1.2;

export const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Computes the position (1-based) within the current retry cycle.
 * Because replay bumps max_attempts = attempt_count + RETRY_CYCLE_SIZE instead
 * of resetting attempt_count, deriving position from remaining attempts keeps
 * the 3s -> 8s -> 20s -> 45s schedule intact across any number of replays.
 */
export function getAttemptPositionInCycle(
  attemptCount: number,
  maxAttempts: number,
  cycleSize: number = RETRY_CYCLE_SIZE,
): number {
  const cycleStart = Math.max(0, maxAttempts - cycleSize);
  const position = attemptCount - cycleStart;
  return Math.max(1, position);
}

/**
 * Returns the delay in milliseconds before the next retry attempt, or null if
 * the delivery has exhausted its attempt budget (attemptCount >= maxAttempts).
 */
export function computeRetryDelayMs(
  attemptCount: number,
  maxAttempts: number,
  options?: {
    random?: () => number;
    retryAfterMs?: number | null;
    delaysMs?: readonly number[];
    cycleSize?: number;
  },
): number | null {
  if (attemptCount >= maxAttempts) {
    return null;
  }

  const delays = options?.delaysMs ?? BACKOFF_DELAYS_MS;
  const cycleSize = options?.cycleSize ?? RETRY_CYCLE_SIZE;
  const position = getAttemptPositionInCycle(attemptCount, maxAttempts, cycleSize);
  const idx = Math.min(Math.max(position - 1, 0), delays.length - 1);
  const baseMs = delays[idx] ?? delays[delays.length - 1] ?? 3_000;

  const rand = options?.random ? options.random() : Math.random();
  const factor = JITTER_MIN_FACTOR + rand * (JITTER_MAX_FACTOR - JITTER_MIN_FACTOR);
  const jitteredMs = Math.round(baseMs * factor);

  if (options?.retryAfterMs != null && options.retryAfterMs > 0) {
    return Math.min(Math.max(jitteredMs, options.retryAfterMs), MAX_RETRY_AFTER_MS);
  }

  return jitteredMs;
}
