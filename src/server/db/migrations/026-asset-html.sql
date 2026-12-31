-- Rebuild the assets table to allow the html (H5 courseware) kind. Executed only
-- when the existing assets table still has the old CHECK constraint (see asset-store.ts).
PRAGMA foreign_keys = OFF;

CREATE TABLE assets_with_html (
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

INSERT INTO assets_with_html SELECT id, kind, purpose, name, mime, size, storage_key, checksum, created_at FROM assets;
DROP TABLE assets;
ALTER TABLE assets_with_html RENAME TO assets;

PRAGMA foreign_keys = ON;
