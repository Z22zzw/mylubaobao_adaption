CREATE TABLE IF NOT EXISTS stage_pairings (
  meeting_id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
