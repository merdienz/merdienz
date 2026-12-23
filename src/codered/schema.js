import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const schemaPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'contracts', 'emitter-envelope.v1.schema.json');
export const envelopeSchema = JSON.parse(readFileSync(schemaPath, 'utf8'));

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const LINK_RE = /^tl_[0-9A-HJKMNP-TV-Z]{26}$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const LOC_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_RE = /^(mrd|trz|shd|crd)_[a-z0-9]{8,32}$/;

const TOP_LEVEL = new Set([
  'spec', 'event_id', 'type', 'type_version', 'source', 'tenant_link_id',
  'project_ref', 'occurred_at', 'emitted_at', 'seq', 'incident_ref', 'delivery', 'data',
]);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function push(errors, path, message) {
  errors.push(`${path}: ${message}`);
}

function checkRef(errors, path, value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || !REF_RE.test(value)) {
    push(errors, path, 'must be an opaque ref');
  }
}

function checkTimestamp(errors, path, value) {
  if (typeof value !== 'string' || !TS_RE.test(value)) push(errors, path, 'must be an RFC 3339 UTC timestamp');
}

function checkNoExtra(errors, path, obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) push(errors, path, `unknown field ${key}`);
  }
}

function validateHeartbeat(errors, data) {
  const allowed = new Set(['emitter_version', 'outbox_lag_s', 'outbox_pending', 'dlq_depth', 'delivery_mode']);
  checkNoExtra(errors, 'data', data, allowed);
  if (typeof data.emitter_version !== 'string' || data.emitter_version.length > 64) {
    push(errors, 'data.emitter_version', 'required string');
  }
  if (!Number.isInteger(data.outbox_lag_s) || data.outbox_lag_s < 0) push(errors, 'data.outbox_lag_s', 'required integer >= 0');
  if (data.outbox_pending != null && (!Number.isInteger(data.outbox_pending) || data.outbox_pending < 0)) {
    push(errors, 'data.outbox_pending', 'integer >= 0');
  }
  if (data.dlq_depth != null && (!Number.isInteger(data.dlq_depth) || data.dlq_depth < 0)) {
    push(errors, 'data.dlq_depth', 'integer >= 0');
  }
  if (data.delivery_mode != null && !['push', 'push_degraded', 'paused'].includes(data.delivery_mode)) {
    push(errors, 'data.delivery_mode', 'invalid');
  }
}

function validateSiteDown(errors, data) {
  const allowed = new Set([
    'monitor_id', 'url_ref', 'locations_failed', 'locations_total', 'confirmed',
    'confirm_rule', 'first_failure_at', 'http_status', 'error_class', 'drill',
  ]);
  checkNoExtra(errors, 'data', data, allowed);
  checkRef(errors, 'data.monitor_id', data.monitor_id);
  checkRef(errors, 'data.url_ref', data.url_ref);
  if (!Array.isArray(data.locations_failed) || data.locations_failed.length > 16) {
    push(errors, 'data.locations_failed', 'array required');
  } else {
    const seen = new Set();
    for (const loc of data.locations_failed) {
      if (typeof loc !== 'string' || !LOC_RE.test(loc)) push(errors, 'data.locations_failed', 'invalid location label');
      if (seen.has(loc)) push(errors, 'data.locations_failed', 'uniqueItems');
      seen.add(loc);
    }
  }
  if (!Number.isInteger(data.locations_total) || data.locations_total < 1) push(errors, 'data.locations_total', 'integer >= 1');
  if (typeof data.confirmed !== 'boolean') push(errors, 'data.confirmed', 'boolean required');
  if (data.confirm_rule != null && data.confirm_rule !== 'pc2_two_location') push(errors, 'data.confirm_rule', 'invalid');
  checkTimestamp(errors, 'data.first_failure_at', data.first_failure_at);
  if (data.http_status != null && (!Number.isInteger(data.http_status) || data.http_status < 0 || data.http_status > 599)) {
    push(errors, 'data.http_status', '0-599');
  }
  if (data.error_class != null && !['timeout', 'dns', 'tls', 'connection', 'http_status', 'content_mismatch', 'other'].includes(data.error_class)) {
    push(errors, 'data.error_class', 'invalid');
  }
}

function validateSiteRecovered(errors, data) {
  const allowed = new Set(['monitor_id', 'locations_ok', 'recovered_at', 'downtime_s', 'drill']);
  checkNoExtra(errors, 'data', data, allowed);
  checkRef(errors, 'data.monitor_id', data.monitor_id);
  if (!Array.isArray(data.locations_ok) || data.locations_ok.length > 16) {
    push(errors, 'data.locations_ok', 'array required');
  } else {
    const seen = new Set();
    for (const loc of data.locations_ok) {
      if (typeof loc !== 'string' || !LOC_RE.test(loc)) push(errors, 'data.locations_ok', 'invalid location label');
      if (seen.has(loc)) push(errors, 'data.locations_ok', 'uniqueItems');
      seen.add(loc);
    }
  }
  checkTimestamp(errors, 'data.recovered_at', data.recovered_at);
  if (data.downtime_s != null && (!Number.isInteger(data.downtime_s) || data.downtime_s < 0)) {
    push(errors, 'data.downtime_s', 'integer >= 0');
  }
}

export function validateEnvelope(envelope) {
  const errors = [];
  if (!isObject(envelope)) return { ok: false, errors: ['envelope must be an object'] };
  checkNoExtra(errors, '', envelope, TOP_LEVEL);
  for (const key of envelopeSchema.required) {
    if (envelope[key] === undefined) push(errors, key, 'required');
  }
  if (envelope.spec !== 'codered.event/v1') push(errors, 'spec', 'must be codered.event/v1');
  if (typeof envelope.event_id !== 'string' || !ULID_RE.test(envelope.event_id)) push(errors, 'event_id', 'ULID required');
  if (!envelopeSchema.properties.type.enum.includes(envelope.type)) push(errors, 'type', 'unknown type');
  if (!Number.isInteger(envelope.type_version) || envelope.type_version < 1) push(errors, 'type_version', 'integer >= 1');
  if (!envelopeSchema.properties.source.enum.includes(envelope.source)) push(errors, 'source', 'unknown source');
  if (typeof envelope.tenant_link_id !== 'string' || !LINK_RE.test(envelope.tenant_link_id)) {
    push(errors, 'tenant_link_id', 'tl_ULID required');
  }
  checkRef(errors, 'project_ref', envelope.project_ref);
  checkTimestamp(errors, 'occurred_at', envelope.occurred_at);
  if (envelope.emitted_at != null) checkTimestamp(errors, 'emitted_at', envelope.emitted_at);
  if (!Number.isInteger(envelope.seq) || envelope.seq < 0) push(errors, 'seq', 'integer >= 0');
  if (envelope.incident_ref != null && !/^cr_[0-9A-HJKMNP-TV-Z]{26}$/.test(envelope.incident_ref)) {
    push(errors, 'incident_ref', 'cr_ULID');
  }
  if (envelope.delivery != null) {
    if (!isObject(envelope.delivery)) push(errors, 'delivery', 'object');
    else {
      checkNoExtra(errors, 'delivery', envelope.delivery, new Set(['attempt', 'via', 'key_id']));
      if (envelope.delivery.attempt != null && (!Number.isInteger(envelope.delivery.attempt) || envelope.delivery.attempt < 1)) {
        push(errors, 'delivery.attempt', 'integer >= 1');
      }
      if (envelope.delivery.via != null && !['webhook', 'poll'].includes(envelope.delivery.via)) {
        push(errors, 'delivery.via', 'invalid');
      }
      if (envelope.delivery.key_id != null && !KEY_RE.test(envelope.delivery.key_id)) {
        push(errors, 'delivery.key_id', 'invalid kid');
      }
    }
  }
  if (!isObject(envelope.data)) push(errors, 'data', 'object required');
  else if (envelope.type === 'merdienz.site_down') {
    if (envelope.source !== 'merdienz') push(errors, 'source', 'must be merdienz');
    validateSiteDown(errors, envelope.data);
  } else if (envelope.type === 'merdienz.site_recovered') {
    if (envelope.source !== 'merdienz') push(errors, 'source', 'must be merdienz');
    validateSiteRecovered(errors, envelope.data);
  } else if (envelope.type === 'merdienz.heartbeat') {
    if (envelope.source !== 'merdienz') push(errors, 'source', 'must be merdienz');
    validateHeartbeat(errors, envelope.data);
  }
  return { ok: errors.length === 0, errors };
}

export function assertValidEnvelope(envelope) {
  const result = validateEnvelope(envelope);
  if (!result.ok) {
    const err = new Error(`envelope schema invalid: ${result.errors.join('; ')}`);
    err.code = 'ENVELOPE_INVALID';
    err.errors = result.errors;
    throw err;
  }
  return envelope;
}
