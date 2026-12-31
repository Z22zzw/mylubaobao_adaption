CREATE TABLE IF NOT EXISTS meeting_minutes_phase_schedule (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  contract_version TEXT NOT NULL,
  last_check_at INTEGER,
  next_check_at INTEGER,
  next_check_chars INTEGER,
  last_check_chars INTEGER NOT NULL DEFAULT 0,
  last_action TEXT CHECK (last_action IN ('emit', 'hold', 'error')),
  last_reason TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
