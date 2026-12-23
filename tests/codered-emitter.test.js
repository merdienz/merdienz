import { describe, expect, it } from 'vitest';
import { createMailer } from '../src/alerts/email.js';
import { checkSite } from '../src/check-site.js';
import { isCoderedEmitterEnabled } from '../src/codered/flag.js';
import { buildEnvelope, MERDIENZ_EVENT_TYPES } from '../src/codered/envelope.js';
import { validateEnvelope } from '../src/codered/schema.js';
import { nextRetryAt, scheduledDelayMs, MAX_RETRY_WINDOW_MS } from '../src/codered/backoff.js';
import { signBody, signatureHeader, verifyRawBodySignature } from '../src/codered/sign.js';
import { encodeCursor, decodeCursor } from '../src/codered/cursor.js';
import { createLink, rotateSigningSecret, promoteNextSecret, revokeLink } from '../src/codered/links.js';
import { enqueueCoderedEvent } from '../src/codered/outbox.js';
import { runCoderedSenderTick } from '../src/codered/sender.js';
import { emitCoderedHeartbeats } from '../src/codered/heartbeat-loop.js';
import { hookMaintenance } from '../src/codered/hooks.js';
import { startScheduler } from '../src/scheduler.js';
import { authHeader, createUser, getDb, resetData, testConfig, withApp } from './helpers.js';
import { newUlid, newTenantLinkId } from '../src/codered/ulid.js';

const BOX = 'codered-test-box-key-32-bytes-ok';

function enabledConfig(extra = {}) {
  return testConfig({
    coderedEmitterEnabled: true,
    coderedSecretBoxKey: BOX,
    cookieSecret: BOX,
    allowPrivateTargets: true,
    ...extra,
  });
}

function fakeProbe(up, extra = {}) {
  return async () => ({
    up,
    httpStatus: up ? 200 : 503,
    latencyMs: 5,
    error: up ? null : 'status 503',
    ...extra,
  });
}

async function seedSite(db, email = 'codered-ops@example.com') {
  const user = await createUser(db, { email, tier: 'selfhosted' });
  const { rows } = await db.query(
    `INSERT INTO sites (user_id, name, url, interval_seconds, current_status)
     VALUES ($1, 'Web', 'https://monitor.example.invalid', 300, 'unknown')
     RETURNING *`,
    [user.id]
  );
  return { user, site: { ...rows[0], user_email: user.email } };
}

async function makeLink(db, user, config = enabledConfig()) {
  return createLink(db, config, {
    userId: user.id,
    projectRef: 'proj_demo',
    intakeUrl: 'https://intake.example.invalid/v1/code-red/intake',
  });
}

describe('codered feature flag', () => {
  it('defaults OFF and only 1/true/on/yes enable it', () => {
    expect(isCoderedEmitterEnabled({})).toBe(false);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: '' })).toBe(false);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: 'off' })).toBe(false);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: 'TRUE' })).toBe(true);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: 'On' })).toBe(true);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: 'yes' })).toBe(true);
    expect(isCoderedEmitterEnabled({ MERDIENZ_CODERED_EMITTER_ENABLED: '1' })).toBe(true);
  });

  it('returns 404 for /v1/code-red routes and writes no outbox rows when OFF', async () => {
    await withApp(async ({ app, db }) => {
      const user = await createUser(db, { email: 'flag-off@example.com' });
      const events = await app.inject({ method: 'GET', url: '/v1/code-red/events' });
      expect(events.statusCode).toBe(404);
      const links = await app.inject({
        method: 'POST',
        url: '/v1/code-red/links',
        headers: { ...authHeader(user), 'content-type': 'application/json' },
        payload: { project_ref: 'proj_demo', intake_url: 'https://intake.example.invalid/v1/code-red/intake' },
      });
      expect(links.statusCode).toBe(404);
      const { site } = await seedSite(db, 'flag-off-site@example.com');
      await checkSite(site, {
        db,
        mailer: createMailer(testConfig()),
        config: testConfig(),
        probeA: fakeProbe(false),
        callB: fakeProbe(false),
      });
      const outbox = await db.query('SELECT COUNT(*)::int AS n FROM codered_outbox');
      expect(outbox.rows[0].n).toBe(0);
      let fetches = 0;
      const tick = await runCoderedSenderTick({
        db,
        config: testConfig(),
        fetchFn: async () => {
          fetches += 1;
          return { status: 202, headers: { get: () => null } };
        },
      });
      expect(tick.skipped).toBe(true);
      expect(fetches).toBe(0);
      const scheduler = startScheduler({ db, mailer: null, config: testConfig(), logger: null });
      scheduler.stop();
    });
  });
});

describe('codered envelope builder', () => {
  it('builds schema-valid envelopes for all eight Merdienz product event types', () => {
    const tenant = newTenantLinkId();
    const monitor = 'mon_demo';
    for (const [i, productType] of MERDIENZ_EVENT_TYPES.entries()) {
      const envelope = buildEnvelope(productType, {
        eventId: newUlid(),
        tenantLinkId: tenant,
        projectRef: 'proj_demo',
        seq: i,
        occurredAt: '2026-12-23T00:00:00Z',
        monitorId: monitor,
        urlRef: monitor,
        locationsFailed: productType === 'merdienz.alert.degraded' ? ['probe-a'] : ['probe-a', 'probe-b'],
        locationsOk: ['probe-a'],
        locationsTotal: 2,
        confirmed: productType !== 'merdienz.alert.degraded',
        firstFailureAt: '2026-12-23T00:00:00Z',
        recoveredAt: '2026-12-23T00:05:00Z',
        httpStatus: 503,
        errorClass: 'http_status',
        outboxLagS: 0,
        dlqDepth: 0,
        outboxPending: 0,
        deliveryMode: 'push',
      });
      const result = validateEnvelope(envelope);
      expect(result.ok, `${productType}: ${result.errors.join('; ')}`).toBe(true);
      expect(JSON.stringify(envelope)).not.toMatch(/https?:\/\//);
      expect(JSON.stringify(envelope)).not.toMatch(/@/);
    }
  });

  it('rejects unknown top-level fields', () => {
    const envelope = buildEnvelope('merdienz.heartbeat', {
      tenantLinkId: newTenantLinkId(),
      projectRef: 'proj_demo',
      seq: 0,
      occurredAt: '2026-12-23T00:00:00Z',
      outboxLagS: 1,
    });
    envelope.extra = true;
    expect(validateEnvelope(envelope).ok).toBe(false);
  });
});

describe('PC-2 confirmation gate and transactional outbox', () => {
  it('does not emit on a single-probe failure and emits confirmed down after both probes fail', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const { user, site } = await seedSite(db);
    await makeLink(db, user, config);

    const unconfirmed = await checkSite(site, {
      db,
      mailer: createMailer(config),
      config,
      probeA: fakeProbe(false),
      callB: fakeProbe(true),
    });
    expect(unconfirmed.status).toBe('unconfirmed');
    let rows = await db.query(`SELECT type, payload FROM codered_outbox`);
    expect(rows.rowCount).toBe(0);

    const down = await checkSite(site, {
      db,
      mailer: createMailer(config),
      config,
      probeA: fakeProbe(false),
      callB: fakeProbe(false),
    });
    expect(down.status).toBe('down');
    rows = await db.query(`SELECT type, payload FROM codered_outbox ORDER BY seq`);
    expect(rows.rowCount).toBe(1);
    const payload = JSON.parse(rows.rows[0].payload);
    expect(payload.type).toBe('merdienz.site_down');
    expect(payload.data.confirmed).toBe(true);
    expect(payload.data.confirm_rule).toBe('pc2_two_location');
    expect(validateEnvelope(payload).ok).toBe(true);

    const recovered = await checkSite(
      { ...site, current_status: 'down' },
      { db, mailer: createMailer(config), config, probeA: fakeProbe(true), callB: fakeProbe(true) }
    );
    expect(recovered.status).toBe('up');
    rows = await db.query(`SELECT type FROM codered_outbox ORDER BY seq`);
    expect(rows.rows.map((r) => r.type)).toEqual(['merdienz.site_down', 'merdienz.site_recovered']);
  });

  it('does not suppress the product down alert when Code Red enqueue fails', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const { user, site } = await seedSite(db, 'alert-still@example.com');
    await makeLink(db, user, config);
    await db.query(`ALTER TABLE codered_outbox ADD CONSTRAINT codered_force_fail CHECK (false) NOT VALID`);
    const mailer = createMailer(config);
    try {
      const down = await checkSite(site, {
        db,
        mailer,
        config,
        probeA: fakeProbe(false),
        callB: fakeProbe(false),
      });
      expect(down.status).toBe('down');
      expect(mailer.inbox).toHaveLength(1);
      const incidents = await db.query(`SELECT * FROM incidents WHERE site_id = $1 AND status = 'open'`, [site.id]);
      expect(incidents.rowCount).toBe(1);
    } finally {
      await db.query(`ALTER TABLE codered_outbox DROP CONSTRAINT IF EXISTS codered_force_fail`);
    }
  });
});

describe('sender retry, signatures, and DLQ', () => {
  it('signs the raw body and marks 2xx as sent', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const { user, site } = await seedSite(db, 'sender@example.com');
    const created = await makeLink(db, user, config);
    await checkSite(site, {
      db, mailer: createMailer(config), config, probeA: fakeProbe(false), callB: fakeProbe(false),
    });
    const secret = created.signing_key.split('_').slice(2).join('_');
    let seen;
    const tick = await runCoderedSenderTick({
      db,
      config,
      fetchFn: async (_url, init) => {
        seen = init;
        const header = init.headers['X-CodeRed-Signature'];
        expect(verifyRawBodySignature({ secret, header, rawBody: init.body })).toBe(true);
        expect(verifyRawBodySignature({ secret, header, rawBody: `${init.body} ` })).toBe(false);
        return { status: 202, headers: { get: () => null } };
      },
    });
    expect(tick.claimed).toBe(1);
    expect(seen.headers['X-CodeRed-Spec']).toBe('codered.event/v1');
    expect(seen.headers['Content-Type']).toBe('application/json');
    const row = await db.query(`SELECT state FROM codered_outbox`);
    expect(row.rows[0].state).toBe('sent');
  });

  it('treats 413/422 as dead, 401 as dead with link error, 429 as retry, and expires after 24h', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const user = await createUser(db, { email: 'dlq@example.com' });
    const created = await makeLink(db, user, config);

    async function insertPending() {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await enqueueCoderedEvent(client, {
          env: config,
          userId: user.id,
          projectRef: 'proj_demo',
          productType: 'merdienz.heartbeat',
          input: { outboxLagS: 0 },
        });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }

    await insertPending();
    await runCoderedSenderTick({
      db, config, fetchFn: async () => ({ status: 422, headers: { get: () => null } }),
    });
    expect((await db.query(`SELECT state, last_error_class FROM codered_outbox`)).rows[0]).toMatchObject({
      state: 'dead', last_error_class: 'http_422',
    });

    await db.query('DELETE FROM codered_outbox');
    await insertPending();
    await runCoderedSenderTick({
      db, config, fetchFn: async () => ({ status: 413, headers: { get: () => null } }),
    });
    expect((await db.query(`SELECT state FROM codered_outbox`)).rows[0].state).toBe('dead');

    await db.query('DELETE FROM codered_outbox');
    await insertPending();
    await runCoderedSenderTick({
      db, config, fetchFn: async () => ({ status: 401, headers: { get: () => null } }),
    });
    expect((await db.query(`SELECT state FROM codered_outbox`)).rows[0].state).toBe('dead');
    expect((await db.query(`SELECT last_error_class FROM codered_links WHERE id = $1`, [created.link.id])).rows[0].last_error_class).toBe('http_401');

    await db.query('DELETE FROM codered_outbox');
    await insertPending();
    await runCoderedSenderTick({
      db, config, fetchFn: async () => ({ status: 429, headers: { get: () => '12' } }),
    });
    const retry = (await db.query(`SELECT state, last_error_class FROM codered_outbox`)).rows[0];
    expect(retry.state).toBe('retry');
    expect(retry.last_error_class).toBe('http_429');

    await db.query(`UPDATE codered_outbox SET created_at = now() - interval '25 hours', state = 'retry', next_attempt_at = now()`);
    await runCoderedSenderTick({
      db, config, fetchFn: async () => ({ status: 500, headers: { get: () => null } }),
    });
    expect((await db.query(`SELECT state, last_error_class FROM codered_outbox`)).rows[0].state).toBe('dead');
  });

  it('reclaims sending rows whose lock has expired', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const user = await createUser(db, { email: 'reclaim@example.com' });
    await makeLink(db, user, config);
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await enqueueCoderedEvent(client, {
        env: config, userId: user.id, projectRef: 'proj_demo', productType: 'merdienz.heartbeat', input: { outboxLagS: 0 },
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await db.query(
      `UPDATE codered_outbox
          SET state = 'sending', locked_until = now() - interval '1 minute'`
    );
    let fetches = 0;
    const tick = await runCoderedSenderTick({
      db,
      config,
      fetchFn: async () => {
        fetches += 1;
        return { status: 202, headers: { get: () => null } };
      },
    });
    expect(tick.claimed).toBe(1);
    expect(fetches).toBe(1);
    expect((await db.query(`SELECT state FROM codered_outbox`)).rows[0].state).toBe('sent');
  });

  it('uses the documented backoff caps and dual-secret signatures during rotation', async () => {
    expect(scheduledDelayMs(1)).toBe(10_000);
    expect(scheduledDelayMs(2)).toBe(30_000);
    expect(scheduledDelayMs(3)).toBe(120_000);
    expect(scheduledDelayMs(4)).toBe(600_000);
    expect(scheduledDelayMs(5)).toBe(1_800_000);
    const expired = nextRetryAt({
      attemptsAfterFailure: 1,
      createdAt: new Date(Date.now() - MAX_RETRY_WINDOW_MS - 1000),
      now: new Date(),
      random: () => 0,
    });
    expect(expired).toBeNull();

    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const user = await createUser(db, { email: 'rotate@example.com' });
    const created = await makeLink(db, user, config);
    const rotated = await rotateSigningSecret(db, config, { userId: user.id, linkId: created.link.id });
    const currentSecret = created.signing_key.split('_').slice(2).join('_');
    const nextSecret = rotated.signing_key.split('_').slice(2).join('_');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await enqueueCoderedEvent(client, {
        env: config, userId: user.id, projectRef: 'proj_demo', productType: 'merdienz.heartbeat', input: { outboxLagS: 0 },
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await runCoderedSenderTick({
      db,
      config,
      fetchFn: async (_url, init) => {
        const header = init.headers['X-CodeRed-Signature'];
        expect(header.split('v1=').length - 1).toBe(2);
        expect(verifyRawBodySignature({ secrets: [currentSecret, nextSecret], header, rawBody: init.body })).toBe(true);
        return { status: 202, headers: { get: () => null } };
      },
    });
    await promoteNextSecret(db, config, { userId: user.id, linkId: created.link.id });
    const link = (await db.query(`SELECT current_kid, next_kid FROM codered_links WHERE id = $1`, [created.link.id])).rows[0];
    expect(link.next_kid).toBeNull();
    expect(`mrd_${link.current_kid}`).toBe(rotated.next_kid);
  });
});

describe('polling fallback and key admin', () => {
  it('paginates, rejects cross-link cursors, expires old cursors, and includes dead rows', async () => {
    await withApp(async ({ app, db }) => {
      const config = enabledConfig();
      const user = await createUser(db, { email: 'poll@example.com' });
      const other = await createUser(db, { email: 'poll-other@example.com' });
      const linkA = await makeLink(db, user, config);
      const linkB = await makeLink(db, other, config);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        for (let i = 0; i < 3; i += 1) {
          await enqueueCoderedEvent(client, {
            env: config, userId: user.id, projectRef: 'proj_demo', productType: 'merdienz.heartbeat', input: { outboxLagS: i },
          });
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      await db.query(`UPDATE codered_outbox SET state = 'dead' WHERE seq = 1 AND tenant_link_id = $1`, [linkA.link.id]);

      const page1 = await app.inject({
        method: 'GET',
        url: '/v1/code-red/events?limit=2',
        headers: { authorization: `Bearer ${linkA.poll_token}` },
      });
      expect(page1.statusCode).toBe(200);
      const body1 = page1.json();
      expect(body1.spec).toBe('codered.events-page/v1');
      expect(body1.events).toHaveLength(2);
      expect(body1.events.map((e) => e.seq)).toEqual([0, 1]);
      expect(body1.has_more).toBe(true);

      const stolen = await app.inject({
        method: 'GET',
        url: `/v1/code-red/events?cursor=${encodeURIComponent(body1.next_cursor)}`,
        headers: { authorization: `Bearer ${linkB.poll_token}` },
      });
      expect(stolen.statusCode).toBe(403);

      const page2 = await app.inject({
        method: 'GET',
        url: `/v1/code-red/events?cursor=${encodeURIComponent(body1.next_cursor)}&limit=2`,
        headers: { authorization: `Bearer ${linkA.poll_token}` },
      });
      expect(page2.statusCode).toBe(200);
      expect(page2.json().events).toHaveLength(1);

      await db.query(`UPDATE codered_outbox SET created_at = now() - interval '8 days' WHERE tenant_link_id = $1`, [linkA.link.id]);
      const expired = await app.inject({
        method: 'GET',
        url: `/v1/code-red/events?cursor=${encodeURIComponent(body1.next_cursor)}`,
        headers: { authorization: `Bearer ${linkA.poll_token}` },
      });
      expect(expired.statusCode).toBe(410);

      const bad = await app.inject({
        method: 'GET',
        url: '/v1/code-red/events',
        headers: { authorization: 'Bearer crd_deadbeef_notavalidtokenvalue' },
      });
      expect(bad.statusCode).toBe(401);
    }, { config: enabledConfig() });
  });

  it('shows secrets once, revokes immediately, and emits heartbeats with lag and DLQ depth', async () => {
    const db = await getDb();
    await resetData(db);
    const config = enabledConfig();
    const user = await createUser(db, { email: 'admin-keys@example.com' });
    const created = await makeLink(db, user, config);
    expect(created.signing_key.startsWith('mrd_')).toBe(true);
    expect(created.poll_token.startsWith('crd_')).toBe(true);
    const stored = await db.query(`SELECT current_secret_enc FROM codered_links WHERE id = $1`, [created.link.id]);
    expect(stored.rows[0].current_secret_enc).not.toContain(created.signing_key);
    const tokenRow = await db.query(`SELECT token_hash FROM codered_poll_tokens`);
    expect(tokenRow.rows[0].token_hash).not.toBe(created.poll_token);

    await emitCoderedHeartbeats(db, { env: config });
    const hb = await db.query(`SELECT payload FROM codered_outbox WHERE type = 'merdienz.heartbeat'`);
    expect(hb.rowCount).toBe(1);
    const envelope = JSON.parse(hb.rows[0].payload);
    expect(envelope.data.outbox_lag_s).toBeGreaterThanOrEqual(0);
    expect(envelope.data.dlq_depth).toBe(0);
    expect(validateEnvelope(envelope).ok).toBe(true);

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await hookMaintenance(client, {
        env: config, userId: user.id, projectRef: 'proj_demo', started: true,
      });
      await hookMaintenance(client, {
        env: config, userId: user.id, projectRef: 'proj_demo', started: false,
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    await revokeLink(db, { userId: user.id, linkId: created.link.id });
    const { authenticatePollToken } = await import('../src/codered/links.js');
    const auth = await authenticatePollToken(db, `Bearer ${created.poll_token}`);
    expect(auth.ok).toBe(false);
    expect(auth.status).toBe(401);
  });

  it('round-trips HMAC cursors', () => {
    const cursor = encodeCursor({ tenantLinkId: newTenantLinkId(), lastSeq: 4, lastEventId: newUlid() }, BOX);
    const decoded = decodeCursor(cursor, BOX);
    expect(decoded.ok).toBe(true);
    expect(decoded.lastSeq).toBe(4);
    expect(decodeCursor(cursor, 'other-secret').ok).toBe(false);
  });

  it('pages every event from two sites on the same link with limit=1', async () => {
    await withApp(async ({ app, db }) => {
      const config = enabledConfig();
      const user = await createUser(db, { email: 'multi-site@example.com' });
      const link = await makeLink(db, user, config);
      const sites = [];
      for (const name of ['SiteA', 'SiteB']) {
        const { rows } = await db.query(
          `INSERT INTO sites (user_id, name, url, interval_seconds, current_status)
           VALUES ($1, $2, 'https://monitor.example.invalid', 300, 'unknown')
           RETURNING *`,
          [user.id, name]
        );
        sites.push({ ...rows[0], user_email: user.email });
      }
      for (const site of sites) {
        const down = await checkSite(site, {
          db, mailer: createMailer(config), config, probeA: fakeProbe(false), callB: fakeProbe(false),
        });
        expect(down.status).toBe('down');
      }
      const stored = await db.query(
        `SELECT id, seq, project_ref FROM codered_outbox WHERE tenant_link_id = $1 ORDER BY seq ASC`,
        [link.link.id]
      );
      expect(stored.rowCount).toBe(2);
      expect(stored.rows.map((r) => Number(r.seq))).toEqual([0, 1]);
      expect(new Set(stored.rows.map((r) => r.project_ref)).size).toBe(2);

      const seen = [];
      let cursor = '';
      for (let i = 0; i < 5; i += 1) {
        const url = cursor
          ? `/v1/code-red/events?limit=1&cursor=${encodeURIComponent(cursor)}`
          : '/v1/code-red/events?limit=1';
        const page = await app.inject({
          method: 'GET',
          url,
          headers: { authorization: `Bearer ${link.poll_token}` },
        });
        expect(page.statusCode).toBe(200);
        const body = page.json();
        if (body.events.length === 0) break;
        seen.push(...body.events);
        cursor = body.next_cursor;
        if (!body.has_more) break;
      }
      expect(seen).toHaveLength(2);
      expect(seen.map((e) => e.event_id).sort()).toEqual(stored.rows.map((r) => r.id).sort());
      expect(seen.map((e) => e.seq)).toEqual([0, 1]);
      expect(new Set(seen.map((e) => e.event_id)).size).toBe(2);
    }, { config: enabledConfig() });
  });

  it('fails closed when the cursor secret is missing', async () => {
    expect(() => encodeCursor({ tenantLinkId: newTenantLinkId(), lastSeq: 0, lastEventId: newUlid() }, '')).toThrow(/cursor secret/);
    await withApp(async ({ app, db }) => {
      const setup = enabledConfig();
      const user = await createUser(db, { email: 'no-secret@example.com' });
      const link = await makeLink(db, user, setup);
      const page = await app.inject({
        method: 'GET',
        url: '/v1/code-red/events',
        headers: { authorization: `Bearer ${link.poll_token}` },
      });
      expect(page.statusCode).toBe(503);
      expect(page.json().code).toBe('CODERED_CURSOR_SECRET');
    }, { config: enabledConfig({ coderedSecretBoxKey: '', cookieSecret: '' }) });
  });
});

describe('raw body HMAC helper', () => {
  it('matches timestamp.rawBody', () => {
    const body = '{"spec":"codered.event/v1"}';
    const header = signatureHeader('1700000000', [signBody('unit-secret', '1700000000', body)]);
    expect(verifyRawBodySignature({
      secret: 'unit-secret', header, rawBody: body, nowSec: 1700000000,
    })).toBe(true);
  });
});
