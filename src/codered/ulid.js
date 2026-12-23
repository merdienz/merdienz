import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeTime(ms) {
  let t = Number(ms);
  if (!Number.isFinite(t) || t < 0) t = Date.now();
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out = CROCKFORD[t % 32] + out;
    t = Math.floor(t / 32);
  }
  return out;
}

function encodeRandom(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31];
  return out.slice(0, 16);
}

export function newUlid(now = Date.now()) {
  return `${encodeTime(now)}${encodeRandom(randomBytes(10))}`;
}

export function newTenantLinkId(now = Date.now()) {
  return `tl_${newUlid(now)}`;
}

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const TENANT_LINK_RE = /^tl_[0-9A-HJKMNP-TV-Z]{26}$/;
