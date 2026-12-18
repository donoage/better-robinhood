-- Better Robinhood Control Plane — Initial PostgreSQL Schema
-- Run as the migration owner role (e.g. brh_owner).
-- Grant runtime privileges ONLY to a restricted NOSUPERUSER NOBYPASSRLS role (e.g. brh_app).

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  discord_user_id TEXT NOT NULL UNIQUE,
  discord_username TEXT NOT NULL,
  discord_avatar TEXT,
  entitlement_active BOOLEAN NOT NULL DEFAULT FALSE,
  entitlement_roles TEXT[] NOT NULL DEFAULT '{}',
  entitlement_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS web_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('web', 'desktop')),
  desktop_port INTEGER,
  desktop_state TEXT,
  code_challenge TEXT,
  next_path TEXT,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS desktop_auth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_challenge TEXT NOT NULL,
  desktop_port INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_desktop_auth_codes_expires ON desktop_auth_codes(expires_at);

CREATE TABLE IF NOT EXISTS desktop_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_label TEXT,
  revoked_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_desktop_refresh_user ON desktop_refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_desktop_refresh_expires ON desktop_refresh_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_desktop_refresh_revoked ON desktop_refresh_tokens(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS releases (
  version TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('mac-arm64', 'mac-x64', 'win-x64')),
  filename TEXT NOT NULL,
  asset_kind TEXT NOT NULL DEFAULT 'installer' CHECK (asset_kind IN ('installer', 'update', 'blockmap')),
  object_key TEXT NOT NULL,
  sha512 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  metadata_yml TEXT,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (version, platform, filename)
);
CREATE INDEX IF NOT EXISTS idx_releases_platform_kind_published ON releases(platform, asset_kind, published_at DESC);

CREATE TABLE IF NOT EXISTS user_sync_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  prefs_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Tenant Row-Level Security on synced user preferences.
-- Application runtime role MUST be NOSUPERUSER NOBYPASSRLS and call
-- SELECT set_config('app.current_user_id', '<uuid>', true) inside a transaction.
ALTER TABLE user_sync_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sync_preferences FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'user_sync_preferences'
      AND policyname = 'user_sync_preferences_tenant_isolation'
  ) THEN
    CREATE POLICY user_sync_preferences_tenant_isolation
      ON user_sync_preferences
      USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);
  END IF;
END $$;
