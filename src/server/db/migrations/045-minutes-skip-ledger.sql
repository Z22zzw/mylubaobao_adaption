-- 045: 课堂纪要被跳过窗口账本（透明、可核对、可恢复）。
-- 模型判 noop 或结束残余窗口不再静默丢弃：记录时间范围、字数、原因、说明与原文。
CREATE TABLE IF NOT EXISTS meeting_minutes_skips (
  meeting_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  caption_count INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT 'unknown',
  note TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, sequence)
);
CREATE INDEX IF NOT EXISTS meeting_minutes_skips_meeting ON meeting_minutes_skips (meeting_id, start_ms);
