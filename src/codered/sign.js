import { createHmac } from 'node:crypto';
import { safeEqualHex } from './keys.js';

export function signBody(secret, timestampSec, rawBody) {
  return createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
}

export function signatureHeader(timestampSec, hexSignatures) {
  const parts = [`t=${timestampSec}`];
  for (const hex of hexSignatures) parts.push(`v1=${hex}`);
  return parts.join(',');
}

export function parseSignatureHeader(header) {
  let timestamp = '';
  const signatures = [];
  for (const part of String(header || '').split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') timestamp = v;
    if (k === 'v1') signatures.push(v);
  }
  return { timestamp, signatures };
}

export function verifyRawBodySignature({ secret, secrets, header, rawBody, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300 }) {
  const { timestamp, signatures } = parseSignatureHeader(header);
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || signatures.length === 0) return false;
  if (Math.abs(nowSec - ts) > toleranceSec) return false;
  const active = secrets || (secret ? [secret] : []);
  for (const candidate of active) {
    const expected = signBody(candidate, timestamp, rawBody);
    for (const presented of signatures) {
      if (safeEqualHex(expected, presented)) return true;
    }
  }
  return false;
}
