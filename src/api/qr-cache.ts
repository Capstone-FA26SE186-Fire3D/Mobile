/**
 * What a Building QR resolved to moments ago, per account, so the training screen opened from the QR screen draws at
 * once and re-checks in the background. In memory only and short lived: access is always decided by BE, never by this.
 * No imports on purpose: the session module clears it on logout.
 */
export const QR_CACHE_MS = 45_000;

type Entry = { at: number; value: unknown };

const entries = new Map<string, Entry>();
let generation = 0;

const keyOf = (accountId: string, token: string) => `${accountId}\n${token}`;

/** Changes whenever the cache is cleared: an answer requested before a clear must not be stored after it. */
export function qrCacheGeneration(): number {
  return generation;
}

export function readQrCache<T>(accountId: string, token: string, now = Date.now()): T | null {
  const key = keyOf(accountId, token);
  const entry = entries.get(key);
  if (!entry) return null;
  if (now - entry.at >= QR_CACHE_MS || now < entry.at) {
    entries.delete(key);
    return null;
  }
  return entry.value as T;
}

export function writeQrCache(accountId: string, token: string, value: unknown, now = Date.now()) {
  entries.set(keyOf(accountId, token), { at: now, value });
}

export function dropQrCache(accountId: string, token: string) {
  entries.delete(keyOf(accountId, token));
}

/** Logout and a submitted participation code: whatever was resolved before is no longer true. */
export function clearQrCache() {
  generation += 1;
  entries.clear();
}
