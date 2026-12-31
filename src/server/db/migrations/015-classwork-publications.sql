CREATE TABLE IF NOT EXISTS classwork_publications (
  id TEXT NOT NULL PRIMARY KEY,
  meeting_id TEXT REFERENCES meetings(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  withdrawn_at INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS classwork_publications_active_meeting
ON classwork_publications (meeting_id) WHERE withdrawn_at IS NULL;

CREATE INDEX IF NOT EXISTS classwork_publications_meeting ON classwork_publications (meeting_id);

CREATE TABLE IF NOT EXISTS assignment_classwork_publications (
  assignment_id TEXT NOT NULL PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
  publication_id TEXT NOT NULL REFERENCES classwork_publications(id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX IF NOT EXISTS assignment_classwork_publications_publication
ON assignment_classwork_publications (publication_id);

CREATE TRIGGER IF NOT EXISTS remove_unanswered_classwork_publications
BEFORE DELETE ON meetings
BEGIN
  DELETE FROM classwork_publications WHERE meeting_id = OLD.id
    AND NOT EXISTS (SELECT 1 FROM assignment_classwork_publications WHERE publication_id = classwork_publications.id);
END;
