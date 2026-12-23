import { isCoderedEmitterEnabled } from './flag.js';
import { openSecret } from './keys.js';
import { signBody, signatureHeader } from './sign.js';
import { nextRetryAt, parseRetryAfter, MAX_RETRY_WINDOW_MS } from './backoff.js';
import { assertSafeHttpUrl } from '../ssrf.js';

const CLAIM_BATCH = 20;
const SEND_TIMEOUT_MS = 10_000;

function boxSecret(config) {
  return config.coderedSecretBoxKey || config.cookieSecret || '';
}

async function claimBatch(client, limit) {
  const { rows } = await client.query(
    `WITH picked AS (
       SELECT id
         FROM codered_outbox
        WHERE (
                state IN ('pending', 'retry')
                AND next_attempt_at <= now()
              )
           OR (
                state = 'sending'
                AND locked_until IS NOT NULL
                AND locked_until <= now()
              )
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE codered_outbox AS o
        SET state = 'sending',
            locked_until = now() + interval '2 minutes'
       FROM picked
      WHERE o.id = picked.id
      RETURNING o.*`,
    [limit]
  );
  return rows;
}

async function markSent(db, id) {
  await db.query(
    `UPDATE codered_outbox
        SET state = 'sent', sent_at = now(), locked_until = NULL, last_error_class = NULL
      WHERE id = $1`,
    [id]
  );
}

async function markDead(db, id, errorClass) {
  await db.query(
    `UPDATE codered_outbox
        SET state = 'dead', locked_until = NULL, last_error_class = $2, attempts = attempts + 1
      WHERE id = $1`,
    [id, errorClass]
  );
}

async function markRetry(db, row, errorClass, nextAt) {
  await db.query(
    `UPDATE codered_outbox
        SET state = 'retry',
            attempts = attempts + 1,
            next_attempt_at = $2,
            last_error_class = $3,
            locked_until = NULL
      WHERE id = $1`,
    [row.id, nextAt, errorClass]
  );
}

async function markLinkError(db, tenantLinkId, errorClass) {
  await db.query(
    `UPDATE codered_links SET last_error_class = $2, updated_at = now() WHERE id = $1`,
    [tenantLinkId, errorClass]
  );
}

function classifyHttp(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 413 || status === 422) return 'permanent';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate';
  return 'retry';
}

export async function deliverClaimedRow(db, row, { config, fetchFn = fetch, now = new Date(), random = Math.random } = {}) {
  const { rows } = await db.query(`SELECT * FROM codered_links WHERE id = $1`, [row.tenant_link_id]);
  const link = rows[0];
  if (!link || link.status !== 'active' || !link.current_secret_enc || !link.current_kid) {
    await markDead(db, row.id, 'link_inactive');
    return { id: row.id, state: 'dead' };
  }

  const created = new Date(row.created_at);
  if (now.getTime() - created.getTime() >= MAX_RETRY_WINDOW_MS) {
    await markDead(db, row.id, 'retry_window');
    return { id: row.id, state: 'dead' };
  }

  const rawBody = row.payload;
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const currentSecret = openSecret(link.current_secret_enc, boxSecret(config));
  const signatures = [signBody(currentSecret, timestamp, rawBody)];
  if (link.next_secret_enc) {
    signatures.push(signBody(openSecret(link.next_secret_enc, boxSecret(config)), timestamp, rawBody));
  }
  const attempt = (row.attempts || 0) + 1;
  const headers = {
    'Content-Type': 'application/json',
    'X-CodeRed-Spec': 'codered.event/v1',
    'X-CodeRed-Key-Id': `mrd_${link.current_kid}`,
    'X-CodeRed-Event-Id': row.id,
    'X-CodeRed-Delivery-Attempt': String(attempt),
    'X-CodeRed-Signature': signatureHeader(timestamp, signatures),
  };

  let status = 0;
  let retryAfter = null;
  try {
    if (!config.allowPrivateTargets) {
      await assertSafeHttpUrl(link.intake_url, { allowPrivate: false });
    }
    const res = await fetchFn(link.intake_url, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    status = res.status;
    retryAfter = res.headers?.get?.('retry-after') ?? res.headers?.['retry-after'] ?? null;
  } catch {
    status = 0;
  }

  const kind = status === 0 ? 'retry' : classifyHttp(status);
  if (kind === 'ok') {
    await markSent(db, row.id);
    return { id: row.id, state: 'sent' };
  }
  if (kind === 'permanent') {
    await markDead(db, row.id, `http_${status}`);
    return { id: row.id, state: 'dead' };
  }
  if (kind === 'auth') {
    await markDead(db, row.id, `http_${status}`);
    await markLinkError(db, link.id, `http_${status}`);
    return { id: row.id, state: 'dead' };
  }

  const retryAfterMs = kind === 'rate' ? parseRetryAfter(retryAfter, now) : null;
  const nextAt = nextRetryAt({
    attemptsAfterFailure: attempt,
    createdAt: created,
    now,
    random,
    retryAfterMs,
  });
  if (!nextAt) {
    await markDead(db, row.id, kind === 'rate' ? 'http_429' : (status ? `http_${status}` : 'network'));
    return { id: row.id, state: 'dead' };
  }
  await markRetry(db, row, kind === 'rate' ? 'http_429' : (status ? `http_${status}` : 'network'), nextAt);
  return { id: row.id, state: 'retry' };
}

export async function runCoderedSenderTick(deps) {
  const { db, config, fetchFn, logger, now, random } = deps;
  if (!isCoderedEmitterEnabled(config) && !isCoderedEmitterEnabled(process.env)) {
    return { claimed: 0, skipped: true };
  }
  const client = await db.connect();
  let claimed = [];
  try {
    await client.query('BEGIN');
    claimed = await claimBatch(client, CLAIM_BATCH);
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* keep original */ }
    if (logger) logger.error({ err }, 'codered sender claim failed');
    return { claimed: 0, error: true };
  } finally {
    client.release();
  }

  const results = [];
  for (const row of claimed) {
    try {
      results.push(await deliverClaimedRow(db, row, { config, fetchFn, now: now ? new Date(now()) : new Date(), random }));
    } catch (err) {
      if (logger) logger.error({ err, eventId: row.id }, 'codered delivery failed');
      const nextAt = nextRetryAt({
        attemptsAfterFailure: (row.attempts || 0) + 1,
        createdAt: row.created_at,
        now: new Date(),
      });
      if (!nextAt) await markDead(db, row.id, 'sender_error');
      else await markRetry(db, row, 'sender_error', nextAt);
    }
  }
  return { claimed: claimed.length, results };
}
