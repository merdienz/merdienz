import { isCoderedEmitterEnabled } from './flag.js';
import { enqueueCoderedEventSafe, loadUserIdForSite } from './outbox.js';

export async function hookConfirmedDown(client, { env, site, a, b, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  const userId = site.user_id || await loadUserIdForSite(client, site.id);
  if (!userId) return null;
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef: String(site.id),
    productType: 'merdienz.alert.down',
    input: {
      monitorId: String(site.id),
      urlRef: String(site.id),
      locationsFailed: ['probe-a', 'probe-b'],
      locationsTotal: 2,
      confirmed: true,
      firstFailureAt: new Date(),
      httpStatus: a?.httpStatus ?? b?.httpStatus ?? undefined,
      error: a?.error || b?.error,
    },
  }, logger);
}

export async function hookConfirmedRecovery(client, { env, site, incident, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  const userId = site.user_id || await loadUserIdForSite(client, site.id);
  if (!userId) return null;
  let downtimeS = 0;
  if (incident?.started_at) {
    downtimeS = Math.max(0, Math.floor((Date.now() - new Date(incident.started_at).getTime()) / 1000));
  }
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef: String(site.id),
    productType: 'merdienz.alert.recovered',
    input: {
      monitorId: String(site.id),
      locationsOk: ['probe-a'],
      recoveredAt: new Date(),
      downtimeS,
    },
  }, logger);
}

export async function hookSslExpiring(client, { env, site, daysLeft, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  const userId = site.user_id || await loadUserIdForSite(client, site.id);
  if (!userId) return null;
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef: String(site.id),
    productType: 'merdienz.alert.ssl_expiring',
    input: {
      monitorId: String(site.id),
      outboxLagS: 0,
      outboxPending: 0,
      dlqDepth: 0,
      deliveryMode: 'push',
      daysLeft,
    },
  }, logger);
}

export async function hookDomainExpiring(client, { env, site, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  const userId = site.user_id || await loadUserIdForSite(client, site.id);
  if (!userId) return null;
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef: String(site.id),
    productType: 'merdienz.alert.domain_expiring',
    input: {
      monitorId: String(site.id).replace(/-/g, ''),
      outboxLagS: 0,
    },
  }, logger);
}

export async function hookMaintenance(client, { env, userId, projectRef, started, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef,
    productType: started ? 'merdienz.maintenance.started' : 'merdienz.maintenance.ended',
    input: { outboxLagS: 0 },
  }, logger);
}

export async function hookDegraded(client, { env, site, a, logger }) {
  if (!isCoderedEmitterEnabled(env)) return null;
  const userId = site.user_id || await loadUserIdForSite(client, site.id);
  if (!userId) return null;
  return enqueueCoderedEventSafe(client, {
    env,
    userId,
    projectRef: String(site.id),
    productType: 'merdienz.alert.degraded',
    input: {
      monitorId: String(site.id),
      urlRef: String(site.id),
      locationsFailed: ['probe-a'],
      locationsTotal: 2,
      confirmed: false,
      firstFailureAt: new Date(),
      httpStatus: a?.httpStatus ?? undefined,
      error: a?.error,
    },
  }, logger);
}
