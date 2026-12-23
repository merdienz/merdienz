import { decodeCursor, encodeCursor, requireCursorSecret } from './cursor.js';
import { outboxHealth, OUTBOX_RETENTION_DAYS } from './outbox.js';
import { EMITTER_VERSION } from './envelope.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

function cursorSecret(config) {
  return requireCursorSecret(config?.coderedSecretBoxKey || config?.cookieSecret || '');
}

export async function pollEvents(db, config, { tenantLinkId, cursor, limit }) {
  let secret;
  try {
    secret = cursorSecret(config);
  } catch (err) {
    return { status: 503, body: { error: 'codered cursor secret is not configured', code: err.code || 'CODERED_CURSOR_SECRET' } };
  }
  let take = Number.parseInt(limit, 10);
  if (!Number.isInteger(take) || take <= 0) take = DEFAULT_LIMIT;
  if (take > MAX_LIMIT) take = MAX_LIMIT;

  let afterSeq = -1;
  if (cursor) {
    const decoded = decodeCursor(cursor, secret);
    if (!decoded.ok) {
      return { status: 400, body: { error: 'invalid cursor', code: 'BAD_CURSOR' } };
    }
    if (decoded.tenantLinkId !== tenantLinkId) {
      return { status: 403, body: { error: 'forbidden', code: 'CURSOR_LINK' } };
    }
    const { rows } = await db.query(
      `SELECT created_at FROM codered_outbox WHERE id = $1 AND tenant_link_id = $2`,
      [decoded.lastEventId, tenantLinkId]
    );
    if (!rows[0]) {
      const oldest = await db.query(
        `SELECT MIN(created_at) AS oldest FROM codered_outbox WHERE tenant_link_id = $1`,
        [tenantLinkId]
      );
      if (oldest.rows[0]?.oldest) {
        return { status: 410, body: { error: 'cursor_expired', code: 'cursor_expired' } };
      }
    } else {
      const ageMs = Date.now() - new Date(rows[0].created_at).getTime();
      if (ageMs > OUTBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000) {
        return { status: 410, body: { error: 'cursor_expired', code: 'cursor_expired' } };
      }
    }
    afterSeq = decoded.lastSeq;
  }

  const { rows } = await db.query(
    `SELECT id, seq, payload, state
       FROM codered_outbox
      WHERE tenant_link_id = $1
        AND seq > $2
        AND state IN ('pending', 'sending', 'sent', 'retry', 'dead')
      ORDER BY seq ASC
      LIMIT $3`,
    [tenantLinkId, afterSeq, take + 1]
  );
  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  const events = page.map((row) => JSON.parse(row.payload));
  const last = page[page.length - 1];
  const nextCursor = last
    ? encodeCursor({ tenantLinkId, lastSeq: Number(last.seq), lastEventId: last.id }, secret)
    : (cursor || null);
  const watermarkSeq = last ? Number(last.seq) : Math.max(0, afterSeq);
  const health = await outboxHealth(db, tenantLinkId);
  return {
    status: 200,
    body: {
      spec: 'codered.events-page/v1',
      events,
      next_cursor: nextCursor,
      has_more: hasMore,
      watermark: {
        last_seq: watermarkSeq,
        server_time: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      emitter: {
        version: EMITTER_VERSION,
        outbox_lag_s: health.outbox_lag_s,
        dlq_depth: health.dlq_depth,
      },
    },
  };
}
