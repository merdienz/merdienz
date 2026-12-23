export const RETRY_DELAYS_MS = [
  10_000,
  30_000,
  120_000,
  600_000,
  1_800_000,
  3_600_000,
];

export const MAX_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const HOURLY_MIN_MS = 60 * 60 * 1000;
export const HOURLY_MAX_MS = 2 * 60 * 60 * 1000;

export function scheduledDelayMs(attemptsAfterFailure) {
  const n = Math.max(1, Number(attemptsAfterFailure) || 1);
  if (n <= RETRY_DELAYS_MS.length) return RETRY_DELAYS_MS[n - 1];
  return HOURLY_MAX_MS;
}

export function fullJitterMs(capMs, random = Math.random) {
  const cap = Math.max(0, Number(capMs) || 0);
  return Math.floor(random() * (cap + 1));
}

export function nextRetryAt({ attemptsAfterFailure, createdAt, now = new Date(), random = Math.random, retryAfterMs = null }) {
  const created = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (nowMs - created >= MAX_RETRY_WINDOW_MS) return null;
  let delay;
  if (retryAfterMs != null && Number.isFinite(Number(retryAfterMs))) {
    delay = Math.max(0, Number(retryAfterMs));
  } else if (attemptsAfterFailure > RETRY_DELAYS_MS.length) {
    const span = HOURLY_MAX_MS - HOURLY_MIN_MS;
    delay = HOURLY_MIN_MS + fullJitterMs(span, random);
  } else {
    delay = fullJitterMs(scheduledDelayMs(attemptsAfterFailure), random);
  }
  const next = nowMs + delay;
  if (next - created >= MAX_RETRY_WINDOW_MS) return null;
  return new Date(next);
}

export function parseRetryAfter(header, now = new Date()) {
  if (header == null || header === '') return 10_000;
  const asNum = Number(header);
  if (Number.isFinite(asNum) && asNum >= 0) return Math.floor(asNum * 1000);
  const when = Date.parse(String(header));
  if (Number.isFinite(when)) return Math.max(0, when - now.getTime());
  return 10_000;
}
