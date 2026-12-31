CREATE TABLE IF NOT EXISTS student_field_roles (
  role TEXT PRIMARY KEY NOT NULL CHECK (role IN ('name', 'class')),
  column_name TEXT NOT NULL REFERENCES student_columns(name)
) STRICT;
