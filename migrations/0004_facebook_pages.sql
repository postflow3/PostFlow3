CREATE TABLE IF NOT EXISTS facebook_pages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  encrypted_tokens TEXT NOT NULL,
  token_expires_at TEXT,
  connected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(user_id, page_id)
);
CREATE INDEX IF NOT EXISTS facebook_pages_user_idx ON facebook_pages(user_id);