import { isCoderedEmitterEnabled } from './flag.js';
import { buildEnvelope, serializeEnvelope } from './envelope.js';
import { newUlid } from './ulid.js';

export const OUTBOX_RETENTION_DAYS = 7;

export async function withCoderedSavepoint(client, fn) {
  await client.query('SAVEPOINT codered_emit');
  try {
    const result = await fn();
    await client.query('RELEASE SAVEPOINT codered_emit');
    return result;
  } catch {
    try {
      await client.query('ROLLBACK TO SAVEPOINT codered_emit');
    } catch {
      // Keep the product transaction alive even if the savepoint rollback fails.
    }
    return null;
  }
}

async function activeLinksForUser(client, userId, tenantLinkId) {
  if (tenantLinkId) {
    const { rows } = await client.query(
      `SELECT * FROM codered_links WHERE user_id = $1 AND id = $2 AND status = 'active'`,
      [userId, tenantLinkId]
    );
    return rows;
  }
  const { rows } = await client.query(
    `SELECT * FROM codered_links WHERE user_id = $1 AND status = 'active'`,
    [userId]
  );
  return rows;
}

async function nextSeq(client, tenantLinkId, projectRef) {
  await client.query(
    `SELECT id FROM codered_links WHERE id = $1 FOR UPDATE`,
    [tenantLinkId]
  );
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(seq), -1) + 1 AS seq
       FROM codered_outbox
      WHERE tenant_link_id = $1 AND project_ref = $2`,
    [tenantLinkId, projectRef]
  );
  return Number(rows[0].seq);
}

export async function enqueueCoderedEvent(client, {
  env,
  userId,
  projectRef,
  productType,
  input,
  occurredAt = new Date(),
  tenantLinkId = null,
}) {
  if (!isCoderedEmitterEnabled(env)) return [];
  const links = await activeLinksForUser(client, userId, tenantLinkId);
  const written = [];
  for (const link of links) {
    const seq = await nextSeq(client, link.id, projectRef || link.project_ref);
    const eventId = newUlid();
    const envelope = buildEnvelope(productType, {
      ...input,
      eventId,
      tenantLinkId: link.id,
      projectRef: projectRef || link.project_ref,
      seq,
      occurredAt,
    });
    const payload = serializeEnvelope(envelope);
    await client.query(
      `INSERT INTO codered_outbox (
          id, tenant_link_id, project_ref, type, type_version, seq, payload, state, next_attempt_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending', now())`,
      [eventId, link.id, envelope.project_ref, envelope.type, envelope.type_version, seq, payload]
    );
    written.push(envelope);
  }
  return written;
}

export async function enqueueCoderedEventSafe(client, args, logger) {
  return withCoderedSavepoint(client, async () => {
    try {
      return await enqueueCoderedEvent(client, args);
    } catch (err) {
      if (logger) logger.warn({ err: err.message, code: err.code }, 'codered enqueue failed');
      throw err;
    }
  });
}

export async function loadUserIdForSite(client, siteId) {
  const { rows } = await client.query(`SELECT user_id FROM sites WHERE id = $1`, [siteId]);
  return rows[0]?.user_id || null;
}

export async function outboxHealth(db, tenantLinkId) {
  const { rows } = await db.query(
    `SELECT
        COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (
          WHERE state IN ('pending', 'retry', 'sending')
        ))), 0)::int AS outbox_lag_s,
        COUNT(*) FILTER (WHERE state IN ('pending', 'retry', 'sending'))::int AS outbox_pending,
        COUNT(*) FILTER (WHERE state = 'dead')::int AS dlq_depth
       FROM codered_outbox
      WHERE tenant_link_id = $1`,
    [tenantLinkId]
  );
  return rows[0] || { outbox_lag_s: 0, outbox_pending: 0, dlq_depth: 0 };
}
