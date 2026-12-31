CREATE TABLE IF NOT EXISTS caption_preferences (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  source TEXT NOT NULL CHECK (source IN ('native', 'qwen')),
  corrections TEXT NOT NULL
);
