import { isCoderedEmitterEnabled } from './flag.js';
import { enqueueCoderedEvent } from './outbox.js';
import { outboxHealth } from './outbox.js';

export const DEFAULT_HEARTBEAT_MS = 60_000;

export async function emitCoderedHeartbeats(db, { env, now = new Date() } = {}) {
  if (!isCoderedEmitterEnabled(env)) return { emitted: 0 };
  const { rows } = await db.query(
    `SELECT * FROM codered_links WHERE status = 'active'`
  );
  let emitted = 0;
  for (const link of rows) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const health = await outboxHealth(client, link.id);
      await enqueueCoderedEvent(client, {
        env,
        userId: link.user_id,
        tenantLinkId: link.id,
        projectRef: link.project_ref,
        productType: 'merdienz.heartbeat',
        occurredAt: now,
        input: {
          monitorId: link.project_ref,
          outboxLagS: health.outbox_lag_s,
          outboxPending: health.outbox_pending,
          dlqDepth: health.dlq_depth,
          deliveryMode: health.dlq_depth > 0 || health.outbox_lag_s > 120 ? 'push_degraded' : 'push',
        },
      });
      await client.query('COMMIT');
      emitted += 1;
    } catch {
      try { await client.query('ROLLBACK'); } catch { /* keep going */ }
    } finally {
      client.release();
    }
  }
  return { emitted };
}
