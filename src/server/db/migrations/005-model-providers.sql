CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  configuration_json TEXT NOT NULL CHECK (json_type(configuration_json) = 'object')
) STRICT;
