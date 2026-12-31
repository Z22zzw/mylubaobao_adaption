CREATE TABLE IF NOT EXISTS student_column_removals (
  column_name TEXT PRIMARY KEY NOT NULL REFERENCES student_columns(name) ON DELETE CASCADE
) STRICT;
