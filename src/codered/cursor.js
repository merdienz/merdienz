import { createHmac, timingSafeEqual } from 'node:crypto';

export function requireCursorSecret(secret) {
  const value = String(secret || '').trim();
  if (!value) {
    const err = new Error('codered cursor secret is not configured');
    err.statusCode = 503;
    err.code = 'CODERED_CURSOR_SECRET';
    throw err;
  }
  return value;
}

export function encodeCursor({ tenantLinkId, lastSeq, lastEventId }, secret) {
  const key = requireCursorSecret(secret);
  const payload = Buffer.from(JSON.stringify({
    l: tenantLinkId,
    s: Number(lastSeq),
    e: lastEventId,
  }), 'utf8').toString('base64url');
  const mac = createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}

export function decodeCursor(cursor, secret) {
  const key = requireCursorSecret(secret);
  const raw = String(cursor || '');
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return { ok: false, reason: 'invalid' };
  const payload = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  const expected = createHmac('sha256', key).update(payload).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'invalid' };
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.l !== 'string' || !Number.isInteger(parsed.s) || typeof parsed.e !== 'string') {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, tenantLinkId: parsed.l, lastSeq: parsed.s, lastEventId: parsed.e };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}
