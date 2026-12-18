-- Migration 002: Indexing for periodic auth artifact pruning on desktop_refresh_tokens.
-- Supports BitmapOr index scan for:
--   DELETE FROM desktop_refresh_tokens
--   WHERE expires_at <= ... OR (revoked_at IS NOT NULL AND revoked_at <= ...);

CREATE INDEX IF NOT EXISTS idx_desktop_refresh_expires
  ON desktop_refresh_tokens(expires_at);

CREATE INDEX IF NOT EXISTS idx_desktop_refresh_revoked
  ON desktop_refresh_tokens(revoked_at)
  WHERE revoked_at IS NOT NULL;
