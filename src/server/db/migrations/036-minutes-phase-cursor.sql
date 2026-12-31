-- 阶段纪要游标：每场一行，记录已整理到哪条定稿字幕、累计覆盖了多少条。
-- 游标只在阶段落库成功（或结束时跳过不足 50 字的尾巴）时推进；失败/中止不推进，重启后可继续。
CREATE TABLE IF NOT EXISTS meeting_minutes_phase_state (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  covered_to_ms INTEGER NOT NULL DEFAULT 0,
  segment_count INTEGER NOT NULL DEFAULT 0,
  first_segment_id TEXT,
  last_segment_id TEXT,
  first_start_ms INTEGER,
  updated_at INTEGER NOT NULL
);
