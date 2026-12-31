CREATE TABLE IF NOT EXISTS student_roster_removals (
  student_id TEXT PRIMARY KEY NOT NULL REFERENCES students(id) ON DELETE RESTRICT
) STRICT;

CREATE VIEW IF NOT EXISTS active_students AS
SELECT s.* FROM students s
WHERE NOT EXISTS (SELECT 1 FROM student_roster_removals r WHERE r.student_id = s.id);
