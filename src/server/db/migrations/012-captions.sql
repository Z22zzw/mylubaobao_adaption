CREATE TABLE IF NOT EXISTS meeting_caption_transcripts (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('open', 'stopped', 'error')),
  incomplete INTEGER NOT NULL CHECK (incomplete IN (0, 1))
);

CREATE TABLE IF NOT EXISTS meeting_caption_segments (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meeting_caption_transcripts(meeting_id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
  end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
  -- ASR 原文，写入后永不覆盖：逐字稿是会议材料，必须可回溯。
  text TEXT NOT NULL CHECK (length(text) > 0),
  -- L2 纠错结果。NULL 表示未纠错或无需纠错；读取口径 COALESCE(corrected_text, text)。
  -- 老库由 caption-service 的 ensureColumn 幂等补列，新库由此处一次建好。
  corrected_text TEXT,
  -- 纠错摘要（如「热词规范化 1 处」），用于前端标注“已修正”而不用暴露完整 edit 列表。
  correction_note TEXT,
  UNIQUE (meeting_id, start_ms)
);
