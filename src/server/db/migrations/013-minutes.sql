CREATE TABLE IF NOT EXISTS meeting_minutes (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  provider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('idle', 'waiting', 'updating', 'ready', 'finalizing', 'final', 'empty', 'error')),
  version_json TEXT CHECK (version_json IS NULL OR json_valid(version_json)),
  error TEXT,
  final_requested INTEGER NOT NULL CHECK (final_requested IN (0, 1)),
  qianwen_provider_id TEXT
) STRICT;
