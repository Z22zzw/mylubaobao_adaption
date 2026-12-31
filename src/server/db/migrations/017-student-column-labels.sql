CREATE TABLE IF NOT EXISTS student_column_labels (
  column_name TEXT PRIMARY KEY NOT NULL REFERENCES student_columns(name) ON DELETE CASCADE,
  label TEXT NOT NULL UNIQUE CHECK (label <> column_name)
) STRICT;
