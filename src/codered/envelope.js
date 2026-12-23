import { newUlid } from './ulid.js';
import { assertSafePayload } from './privacy.js';
import { assertValidEnvelope } from './schema.js';

export const EMITTER_VERSION = '0.1.0';
export const CODERED_SPEC = 'codered.event/v1';

// Product event names used by Merdienz hooks. Wire types follow emitter-envelope.v1.
export const MERDIENZ_EVENT_TYPES = Object.freeze([
  'merdienz.alert.down',
  'merdienz.alert.degraded',
  'merdienz.alert.recovered',
  'merdienz.alert.ssl_expiring',
  'merdienz.alert.domain_expiring',
  'merdienz.maintenance.started',
  'merdienz.maintenance.ended',
  'merdienz.heartbeat',
]);

export const CONTRACT_TYPE_BY_PRODUCT = Object.freeze({
  'merdienz.alert.down': 'merdienz.site_down',
  'merdienz.alert.degraded': 'merdienz.site_down',
  'merdienz.alert.recovered': 'merdienz.site_recovered',
  'merdienz.alert.ssl_expiring': 'merdienz.heartbeat',
  'merdienz.alert.domain_expiring': 'merdienz.heartbeat',
  'merdienz.maintenance.started': 'merdienz.heartbeat',
  'merdienz.maintenance.ended': 'merdienz.heartbeat',
  'merdienz.heartbeat': 'merdienz.heartbeat',
  'merdienz.site_down': 'merdienz.site_down',
  'merdienz.site_recovered': 'merdienz.site_recovered',
});

function utcStamp(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function classifyError(error, httpStatus) {
  const text = String(error || '').toLowerCase();
  if (text.includes('timeout') || text.includes('abort')) return 'timeout';
  if (text.includes('dns') || text.includes('enotfound') || text.includes('getaddrinfo')) return 'dns';
  if (text.includes('tls') || text.includes('cert') || text.includes('ssl')) return 'tls';
  if (text.includes('econn') || text.includes('connect') || text.includes('network')) return 'connection';
  if (httpStatus) return 'http_status';
  if (text.includes('mismatch') || text.includes('content')) return 'content_mismatch';
  return 'other';
}

function baseEnvelope({ eventId, type, tenantLinkId, projectRef, occurredAt, seq, data, emittedAt }) {
  const envelope = {
    spec: CODERED_SPEC,
    event_id: eventId || newUlid(),
    type,
    type_version: 1,
    source: 'merdienz',
    tenant_link_id: tenantLinkId,
    project_ref: projectRef,
    occurred_at: utcStamp(occurredAt),
    seq,
    data,
  };
  if (emittedAt) envelope.emitted_at = utcStamp(emittedAt);
  return envelope;
}

export function buildSiteDownEnvelope(input) {
  const locations = Array.isArray(input.locationsFailed) && input.locationsFailed.length
    ? [...new Set(input.locationsFailed)]
    : ['probe-a', 'probe-b'];
  const data = {
    monitor_id: input.monitorId,
    url_ref: input.urlRef || input.monitorId,
    locations_failed: locations,
    locations_total: input.locationsTotal || 2,
    confirmed: input.confirmed !== false,
    confirm_rule: 'pc2_two_location',
    first_failure_at: utcStamp(input.firstFailureAt || input.occurredAt),
  };
  if (input.httpStatus != null) data.http_status = Number(input.httpStatus);
  data.error_class = input.errorClass || classifyError(input.error, input.httpStatus);
  if (input.drill) data.drill = true;
  return baseEnvelope({
    eventId: input.eventId,
    type: 'merdienz.site_down',
    tenantLinkId: input.tenantLinkId,
    projectRef: input.projectRef,
    occurredAt: input.occurredAt,
    seq: input.seq,
    data,
    emittedAt: input.emittedAt,
  });
}

export function buildSiteRecoveredEnvelope(input) {
  const locations = Array.isArray(input.locationsOk) && input.locationsOk.length
    ? [...new Set(input.locationsOk)]
    : ['probe-a'];
  const data = {
    monitor_id: input.monitorId,
    locations_ok: locations,
    recovered_at: utcStamp(input.recoveredAt || input.occurredAt),
  };
  if (input.downtimeS != null) data.downtime_s = Math.max(0, Math.floor(Number(input.downtimeS) || 0));
  if (input.drill) data.drill = true;
  return baseEnvelope({
    eventId: input.eventId,
    type: 'merdienz.site_recovered',
    tenantLinkId: input.tenantLinkId,
    projectRef: input.projectRef,
    occurredAt: input.occurredAt,
    seq: input.seq,
    data,
    emittedAt: input.emittedAt,
  });
}

export function buildHeartbeatEnvelope(input) {
  const data = {
    emitter_version: input.emitterVersion || EMITTER_VERSION,
    outbox_lag_s: Math.max(0, Math.floor(Number(input.outboxLagS) || 0)),
  };
  if (input.outboxPending != null) data.outbox_pending = Math.max(0, Math.floor(Number(input.outboxPending) || 0));
  if (input.dlqDepth != null) data.dlq_depth = Math.max(0, Math.floor(Number(input.dlqDepth) || 0));
  if (input.deliveryMode) data.delivery_mode = input.deliveryMode;
  return baseEnvelope({
    eventId: input.eventId,
    type: 'merdienz.heartbeat',
    tenantLinkId: input.tenantLinkId,
    projectRef: input.projectRef,
    occurredAt: input.occurredAt,
    seq: input.seq,
    data,
    emittedAt: input.emittedAt,
  });
}

export function buildEnvelope(productType, input) {
  const contractType = CONTRACT_TYPE_BY_PRODUCT[productType] || productType;
  let envelope;
  if (contractType === 'merdienz.site_down') {
    envelope = buildSiteDownEnvelope({
      ...input,
      confirmed: productType === 'merdienz.alert.degraded' ? false : input.confirmed,
    });
  } else if (contractType === 'merdienz.site_recovered') {
    envelope = buildSiteRecoveredEnvelope(input);
  } else {
    envelope = buildHeartbeatEnvelope(input);
  }
  assertSafePayload(envelope);
  assertValidEnvelope(envelope);
  return envelope;
}

export function serializeEnvelope(envelope) {
  return JSON.stringify(envelope);
}
