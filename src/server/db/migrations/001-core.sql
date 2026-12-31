CREATE TABLE IF NOT EXISTS app_preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  preferences TEXT NOT NULL CHECK (json_type(preferences) = 'object')
) STRICT;
