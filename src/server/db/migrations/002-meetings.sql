CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY,
  is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  state TEXT NOT NULL CHECK (json_type(state) = 'object')
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS meetings_one_current ON meetings (is_current) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS meeting_command_requests (
  meeting_id TEXT NOT NULL REFERENCES meetings(id),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL CHECK (json_type(result) = 'object'),
  PRIMARY KEY (meeting_id, request_id)
) STRICT;

CREATE TABLE IF NOT EXISTS meeting_schemes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  layouts TEXT NOT NULL CHECK (json_type(layouts) = 'object')
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS meeting_schemes_unique_name ON meeting_schemes (name);
