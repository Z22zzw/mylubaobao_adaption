CREATE TABLE IF NOT EXISTS chat_conversations (
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  title TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS chat_conversations_recent
ON chat_conversations (updated_at DESC, ordinal DESC);

CREATE TABLE IF NOT EXISTS chat_turns (
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  provider_revision INTEGER NOT NULL CHECK (provider_revision > 0),
  model_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  output TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  error TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS chat_turns_conversation ON chat_turns (conversation_id, ordinal);
CREATE UNIQUE INDEX IF NOT EXISTS chat_turns_running
ON chat_turns (conversation_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS chat_attachments (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  name TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('text/plain', 'image/png', 'image/jpeg')),
  size INTEGER NOT NULL CHECK (size > 0 AND size = length(bytes)),
  bytes BLOB NOT NULL,
  UNIQUE (turn_id, position)
) STRICT;
