CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'pdf', 'text', 'ppt', 'word', 'html')),
  purpose TEXT NOT NULL CHECK (purpose IN ('course', 'background')),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  storage_key TEXT NOT NULL UNIQUE CHECK (storage_key = id),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64),
  created_at TEXT NOT NULL,
  CHECK (purpose <> 'background' OR kind = 'image')
) STRICT;

CREATE TABLE IF NOT EXISTS removed_courses (
  asset_id TEXT PRIMARY KEY NOT NULL REFERENCES assets(id)
) STRICT;
