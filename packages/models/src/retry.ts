import { providerFailure, type ModelsError, type ModelsErrorCode } from './errors.js';

/** Waits before each repeated send; the length is the number of retries. */
export const defaultRetryDelaysMs: readonly number[] = Object.freeze([1_000, 2_000, 4_000]);
/** A provider asking for a longer pause gets the failure reported instead of a held-open Run. */
const maxRequestedDelayMs = 20_000;
const transient: readonly ModelsErrorCode[] = ['rate-limited', 'provider-unavailable', 'connection-failed'];

/** Returns the wait before the next attempt, or undefined when this failure is final. `random` is in [0, 1). */
export function retryDelay(error: ModelsError, attempt: number, delays: readonly number[], random: number): number | undefined {
  const delay = delays[attempt - 1];
  if (delay === undefined || !transient.includes(error.code)) return undefined;
  const requested = providerFailure(error)?.retryAfterMs ?? 0;
  if (requested > maxRequestedDelayMs) return undefined;
  return Math.max(requested, Math.round(delay * (1 + random / 4)));
}

/** Reads Retry-After as seconds or an HTTP date. */
export function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  if (/^\d{1,9}$/u.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
