CREATE TABLE IF NOT EXISTS learner_submissions (
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  meeting_id TEXT NOT NULL,
  meeting_topic TEXT NOT NULL,
  learned TEXT NOT NULL,
  acquired TEXT NOT NULL,
  reflection TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  PRIMARY KEY (student_id, meeting_id)
) STRICT;

CREATE INDEX IF NOT EXISTS learner_submissions_student_updated
ON learner_submissions (student_id, updated_at DESC, meeting_id DESC);
