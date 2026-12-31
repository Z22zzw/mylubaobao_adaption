CREATE TABLE IF NOT EXISTS skill_runs (
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL UNIQUE,
  skill_id TEXT NOT NULL,
  skill_version TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  meeting_id TEXT REFERENCES meetings(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
  output TEXT,
  error_code TEXT,
  error_message TEXT,
  CHECK (
    (status = 'completed' AND meeting_id IS NOT NULL AND output IS NOT NULL
      AND json_type(output) = 'object' AND error_code IS NULL AND error_message IS NULL)
    OR (status = 'failed' AND output IS NULL AND error_code IS NOT NULL AND error_message IS NOT NULL)
  )
) STRICT;

CREATE INDEX IF NOT EXISTS skill_runs_conversation ON skill_runs (conversation_id, ordinal DESC);
CREATE INDEX IF NOT EXISTS skill_runs_meeting ON skill_runs (meeting_id);

CREATE TABLE IF NOT EXISTS skill_run_removed_requests (
  request_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS skill_run_removed_requests_conversation
ON skill_run_removed_requests (conversation_id);

CREATE TRIGGER IF NOT EXISTS preserve_skill_request_before_meeting_delete
BEFORE DELETE ON meetings
BEGIN
  INSERT INTO skill_run_removed_requests (request_id, conversation_id)
  SELECT request_id, conversation_id FROM skill_runs WHERE meeting_id = OLD.id;
END;
