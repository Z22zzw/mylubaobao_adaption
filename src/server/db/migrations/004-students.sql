CREATE TABLE IF NOT EXISTS student_columns (
  ordinal INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS students (
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  values_json TEXT NOT NULL CHECK (json_type(values_json) = 'object'),
  source TEXT CHECK (source IS NULL OR json_type(source) = 'object'),
  request_id TEXT UNIQUE,
  request_fingerprint TEXT,
  CHECK ((request_id IS NULL) = (request_fingerprint IS NULL))
) STRICT;

CREATE TABLE IF NOT EXISTS student_imports (
  id TEXT PRIMARY KEY NOT NULL,
  file_name TEXT,
  created_at INTEGER NOT NULL,
  sheets TEXT CHECK (sheets IS NULL OR json_type(sheets) = 'array'),
  commit_fingerprint TEXT,
  result TEXT CHECK (result IS NULL OR json_type(result) = 'object'),
  CHECK ((sheets IS NULL) = (file_name IS NULL)),
  CHECK ((sheets IS NULL) = (result IS NOT NULL)),
  CHECK ((commit_fingerprint IS NULL) = (result IS NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS student_imports_pending_date
ON student_imports (created_at) WHERE result IS NULL;
