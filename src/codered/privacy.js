const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_RE = /https?:\/\//i;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const SECRETISH_RE = /\b(?:mrd|crd|trz|shd)_[a-z0-9]{8,32}_[A-Za-z0-9_-]{16,}\b/;

export function payloadLooksSensitive(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return EMAIL_RE.test(text) || URL_RE.test(text) || IPV4_RE.test(text) || SECRETISH_RE.test(text);
}

export function assertSafePayload(envelope) {
  if (payloadLooksSensitive(envelope)) {
    const err = new Error('codered payload failed privacy filter');
    err.code = 'EMIT_SCRUB_FAILED';
    throw err;
  }
}
