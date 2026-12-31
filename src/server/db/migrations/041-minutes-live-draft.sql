-- 实时纪要草稿层：每场一行，保存当前尚未定稿这一段的要点，原地刷新；定稿后写入 meeting_minutes_phases。
CREATE TABLE IF NOT EXISTS meeting_minutes_drafts (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle', 'updating')),
  start_ms INTEGER,
  end_ms INTEGER,
  coverage_to_ms INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  last_draft_at INTEGER,
  last_draft_chars INTEGER NOT NULL DEFAULT 0,
  last_caption_at INTEGER,
  last_attempt_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
