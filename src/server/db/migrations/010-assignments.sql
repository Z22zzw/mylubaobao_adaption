CREATE TABLE IF NOT EXISTS assignments (
  ordinal INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL CHECK (revision > 0),
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  meeting_id TEXT REFERENCES meetings(id) ON DELETE SET NULL,
  meeting_title TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  submitted_at INTEGER NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS assignments_submitted ON assignments (submitted_at DESC, ordinal DESC);
CREATE INDEX IF NOT EXISTS assignments_student ON assignments (student_id);
CREATE INDEX IF NOT EXISTS assignments_meeting ON assignments (meeting_id);

CREATE TRIGGER IF NOT EXISTS advance_assignment_revision_after_meeting_removal
AFTER UPDATE OF meeting_id ON assignments
WHEN OLD.meeting_id IS NOT NULL AND NEW.meeting_id IS NULL
BEGIN
  UPDATE assignments SET revision = revision + 1 WHERE id = NEW.id;
END;
