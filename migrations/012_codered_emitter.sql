-- Code Red emitter (WP-B): additive tables only. Existing Merdienz tables are unchanged.
-- Feature flag MERDIENZ_CODERED_EMITTER_ENABLED defaults OFF; these tables stay unused until enabled.

CREATE TABLE IF NOT EXISTS codered_links (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  project_ref TEXT NOT NULL,
  intake_url TEXT NOT NULL,
  current_kid TEXT,
  current_secret_enc TEXT,
  next_kid TEXT,
  next_secret_enc TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_error_class TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT codered_links_id_fmt CHECK (id ~ '^tl_[0-9A-HJKMNP-TV-Z]{26}$'),
  CONSTRAINT codered_links_status_chk CHECK (status IN ('active', 'revoked')),
  CONSTRAINT codered_links_project_ref_chk CHECK (project_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$' AND char_length(project_ref) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS codered_links_user_status_idx
  ON codered_links (user_id, status);

CREATE TABLE IF NOT EXISTS codered_outbox (
  id TEXT PRIMARY KEY,
  tenant_link_id TEXT NOT NULL REFERENCES codered_links (id) ON DELETE CASCADE,
  project_ref TEXT NOT NULL,
  type TEXT NOT NULL,
  type_version INTEGER NOT NULL DEFAULT 1,
  seq BIGINT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error_class TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  CONSTRAINT codered_outbox_id_fmt CHECK (id ~ '^[0-9A-HJKMNP-TV-Z]{26}$'),
  CONSTRAINT codered_outbox_state_chk CHECK (state IN ('pending', 'sending', 'sent', 'retry', 'dead')),
  CONSTRAINT codered_outbox_seq_chk CHECK (seq >= 0),
  CONSTRAINT codered_outbox_link_project_seq_uq UNIQUE (tenant_link_id, project_ref, seq)
);

-- Claim path for the independent sender (FOR UPDATE SKIP LOCKED).
CREATE INDEX IF NOT EXISTS codered_outbox_claim_idx
  ON codered_outbox (next_attempt_at, created_at)
  WHERE state IN ('pending', 'retry', 'sending');

-- Polling path: ascending seq within a tenant link.
CREATE INDEX IF NOT EXISTS codered_outbox_link_seq_idx
  ON codered_outbox (tenant_link_id, seq);

CREATE INDEX IF NOT EXISTS codered_outbox_dead_idx
  ON codered_outbox (tenant_link_id)
  WHERE state = 'dead';

CREATE TABLE IF NOT EXISTS codered_poll_tokens (
  kid TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  tenant_link_id TEXT NOT NULL REFERENCES codered_links (id) ON DELETE CASCADE,
  scopes TEXT[] NOT NULL DEFAULT ARRAY['codered:events:read']::TEXT[],
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  CONSTRAINT codered_poll_tokens_kid_fmt CHECK (kid ~ '^[a-z0-9]{8,32}$'),
  CONSTRAINT codered_poll_tokens_status_chk CHECK (status IN ('active', 'revoked'))
);

CREATE INDEX IF NOT EXISTS codered_poll_tokens_link_idx
  ON codered_poll_tokens (tenant_link_id, status);

CREATE TABLE IF NOT EXISTS codered_audit (
  id BIGSERIAL PRIMARY KEY,
  tenant_link_id TEXT,
  actor_user_id UUID,
  action TEXT NOT NULL,
  kid TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
