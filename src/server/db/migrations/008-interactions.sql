CREATE TABLE IF NOT EXISTS interaction_questions (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, sequence),
  UNIQUE (meeting_id, participant_id, client_message_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS interaction_questions_by_participant
  ON interaction_questions (meeting_id, participant_id, sequence);
