import { assertSafeHttpUrl } from '../ssrf.js';
import { isCoderedEmitterEnabled } from './flag.js';
import { formatKey, hashPollToken, newKid, newSecret, openSecret, parsePrefixedKey, pollTokenMatches, sealSecret } from './keys.js';
import { newTenantLinkId } from './ulid.js';

function boxSecret(config) {
  return config.coderedSecretBoxKey || config.cookieSecret || '';
}

async function audit(db, { tenantLinkId, actorUserId, action, kid }) {
  await db.query(
    `INSERT INTO codered_audit (tenant_link_id, actor_user_id, action, kid) VALUES ($1,$2,$3,$4)`,
    [tenantLinkId, actorUserId || null, action, kid || null]
  );
}

function presentLink(row) {
  return {
    id: row.id,
    project_ref: row.project_ref,
    intake_url: row.intake_url,
    status: row.status,
    current_kid: row.current_kid ? `mrd_${row.current_kid}` : null,
    next_kid: row.next_kid ? `mrd_${row.next_kid}` : null,
    last_error_class: row.last_error_class,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
  };
}

export async function createLink(db, config, { userId, projectRef, intakeUrl }) {
  if (!isCoderedEmitterEnabled(config) && !isCoderedEmitterEnabled(process.env)) {
    const err = new Error('not found');
    err.statusCode = 404;
    throw err;
  }
  const ref = String(projectRef || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(ref) || ref.length > 128) {
    const err = new Error('invalid project_ref');
    err.statusCode = 400;
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(String(intakeUrl || ''));
  } catch {
    const err = new Error('invalid intake_url');
    err.statusCode = 400;
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('intake_url must not include credentials');
    err.statusCode = 400;
    throw err;
  }
  if (parsed.protocol !== 'https:' && !(config.allowPrivateTargets && parsed.protocol === 'http:')) {
    const err = new Error('intake_url must be https');
    err.statusCode = 400;
    throw err;
  }
  if (!config.allowPrivateTargets) {
    await assertSafeHttpUrl(parsed.toString(), { allowPrivate: false });
  }

  const id = newTenantLinkId();
  const signKid = newKid();
  const signSecret = newSecret();
  const pollKid = newKid();
  const pollSecret = newSecret();
  const signingKey = formatKey('mrd_', signKid, signSecret);
  const pollToken = formatKey('crd_', pollKid, pollSecret);

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO codered_links (
          id, user_id, project_ref, intake_url, current_kid, current_secret_enc, status
        ) VALUES ($1,$2,$3,$4,$5,$6,'active')`,
      [id, userId, ref, parsed.toString(), signKid, sealSecret(signSecret, boxSecret(config))]
    );
    await client.query(
      `INSERT INTO codered_poll_tokens (kid, token_hash, tenant_link_id, scopes, status)
       VALUES ($1,$2,$3,$4,'active')`,
      [pollKid, hashPollToken(pollToken), id, ['codered:events:read']]
    );
    await audit(client, { tenantLinkId: id, actorUserId: userId, action: 'link_created', kid: signKid });
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* keep original */ }
    throw err;
  } finally {
    client.release();
  }

  return {
    link: {
      id,
      project_ref: ref,
      intake_url: parsed.toString(),
      status: 'active',
      current_kid: `mrd_${signKid}`,
    },
    signing_key: signingKey,
    poll_token: pollToken,
  };
}

export async function rotateSigningSecret(db, config, { userId, linkId }) {
  const { rows } = await db.query(
    `SELECT * FROM codered_links WHERE id = $1 AND user_id = $2`,
    [linkId, userId]
  );
  const link = rows[0];
  if (!link || link.status !== 'active') {
    const err = new Error('not found');
    err.statusCode = 404;
    throw err;
  }
  const nextKid = newKid();
  const nextSecret = newSecret();
  await db.query(
    `UPDATE codered_links
        SET next_kid = $2, next_secret_enc = $3, updated_at = now()
      WHERE id = $1`,
    [linkId, nextKid, sealSecret(nextSecret, boxSecret(config))]
  );
  await audit(db, { tenantLinkId: linkId, actorUserId: userId, action: 'signing_rotate_next', kid: nextKid });
  return {
    link_id: linkId,
    current_kid: link.current_kid ? `mrd_${link.current_kid}` : null,
    next_kid: `mrd_${nextKid}`,
    signing_key: formatKey('mrd_', nextKid, nextSecret),
  };
}

export async function promoteNextSecret(db, config, { userId, linkId }) {
  const { rows } = await db.query(
    `SELECT * FROM codered_links WHERE id = $1 AND user_id = $2 AND status = 'active'`,
    [linkId, userId]
  );
  const link = rows[0];
  if (!link || !link.next_kid || !link.next_secret_enc) {
    const err = new Error('no next secret');
    err.statusCode = 400;
    throw err;
  }
  await db.query(
    `UPDATE codered_links
        SET current_kid = next_kid,
            current_secret_enc = next_secret_enc,
            next_kid = NULL,
            next_secret_enc = NULL,
            updated_at = now()
      WHERE id = $1`,
    [linkId]
  );
  await audit(db, { tenantLinkId: linkId, actorUserId: userId, action: 'signing_retire_old', kid: link.next_kid });
  return { link_id: linkId, current_kid: `mrd_${link.next_kid}` };
}

export async function revokeLink(db, { userId, linkId }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE codered_links
          SET status = 'revoked', revoked_at = now(), updated_at = now(),
              current_secret_enc = NULL, next_secret_enc = NULL
        WHERE id = $1 AND user_id = $2 AND status = 'active'
        RETURNING *`,
      [linkId, userId]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      const err = new Error('not found');
      err.statusCode = 404;
      throw err;
    }
    await client.query(
      `UPDATE codered_poll_tokens
          SET status = 'revoked', revoked_at = now()
        WHERE tenant_link_id = $1 AND status = 'active'`,
      [linkId]
    );
    await audit(client, { tenantLinkId: linkId, actorUserId: userId, action: 'link_revoked' });
    await client.query('COMMIT');
    return presentLink(rows[0]);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* keep original */ }
    throw err;
  } finally {
    client.release();
  }
}

export async function listLinks(db, userId) {
  const { rows } = await db.query(
    `SELECT * FROM codered_links WHERE user_id = $1 ORDER BY created_at ASC`,
    [userId]
  );
  return rows.map(presentLink);
}

export async function authenticatePollToken(db, authorization) {
  const header = String(authorization || '');
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return { ok: false, status: 401 };
  const parsed = parsePrefixedKey(match[1], 'crd_');
  if (!parsed) return { ok: false, status: 401 };
  const { rows } = await db.query(
    `SELECT t.*, l.status AS link_status
       FROM codered_poll_tokens t
       JOIN codered_links l ON l.id = t.tenant_link_id
      WHERE t.kid = $1`,
    [parsed.kid]
  );
  const row = rows[0];
  const dummy = hashPollToken('crd_invalid_token_value_padding');
  const presented = formatKey('crd_', parsed.kid, parsed.secret);
  const hashOk = pollTokenMatches(presented, row?.token_hash || dummy);
  if (!row || !hashOk || row.status !== 'active' || row.link_status !== 'active') {
    return { ok: false, status: 401 };
  }
  if (!Array.isArray(row.scopes) || !row.scopes.includes('codered:events:read')) {
    return { ok: false, status: 403 };
  }
  await db.query(`UPDATE codered_poll_tokens SET last_used_at = now() WHERE kid = $1`, [row.kid]);
  return { ok: true, token: row, tenantLinkId: row.tenant_link_id };
}

export function currentSecretsForLink(link, config) {
  const secrets = [];
  if (link.current_secret_enc) secrets.push(openSecret(link.current_secret_enc, boxSecret(config)));
  if (link.next_secret_enc) secrets.push(openSecret(link.next_secret_enc, boxSecret(config)));
  return secrets;
}
