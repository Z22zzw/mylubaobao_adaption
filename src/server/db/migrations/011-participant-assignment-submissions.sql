CREATE TABLE IF NOT EXISTS participant_assignment_submissions (
  meeting_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  client_submission_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL UNIQUE REFERENCES assignments(id) ON DELETE CASCADE,
  PRIMARY KEY (meeting_id, student_id, client_submission_id)
) STRICT, WITHOUT ROWID;
