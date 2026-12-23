import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hashSecret, hashesEqual } from '../keys.js';

const KID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function newKid(length = 16) {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += KID_ALPHABET[bytes[i] % KID_ALPHABET.length];
  return out;
}

export function newSecret() {
  return randomBytes(32).toString('base64url');
}

export function formatKey(prefix, kid, secret) {
  return `${prefix}${kid}_${secret}`;
}

export function parsePrefixedKey(value, prefix) {
  const raw = String(value || '');
  if (!raw.startsWith(prefix)) return null;
  const rest = raw.slice(prefix.length);
  const split = rest.indexOf('_');
  if (split < 8 || split > 32) return null;
  const kid = rest.slice(0, split);
  const secret = rest.slice(split + 1);
  if (!/^[a-z0-9]{8,32}$/.test(kid) || secret.length < 16) return null;
  return { kid, secret };
}

function boxKey(secret) {
  return createHash('sha256').update(String(secret || ''), 'utf8').digest();
}

export function sealSecret(plaintext, boxSecret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', boxKey(boxSecret), iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64url');
}

export function openSecret(sealed, boxSecret) {
  const buf = Buffer.from(String(sealed || ''), 'base64url');
  if (buf.length < 29) throw new Error('invalid sealed secret');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', boxKey(boxSecret), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export function hashPollToken(token) {
  return hashSecret(token);
}

export function pollTokenMatches(presented, storedHash) {
  const computed = hashPollToken(presented);
  return hashesEqual(computed, storedHash);
}

export function safeEqualHex(a, b) {
  try {
    const left = Buffer.from(String(a), 'hex');
    const right = Buffer.from(String(b), 'hex');
    if (left.length === 0 || left.length !== right.length) return false;
    return timingSafeEqual(left, right);
  } catch {
    return false;
  }
}
