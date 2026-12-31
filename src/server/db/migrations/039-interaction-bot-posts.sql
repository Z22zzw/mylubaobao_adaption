-- 鲁宝宝主动发文（观点分享 share / 课堂提问 question）：只写鲁宝宝自己的表，
-- 不写入真实提问、学生档案、作业与在线人数；evidence_json 记录逐字原文依据与映射到的时间区间。
CREATE TABLE IF NOT EXISTS interaction_bot_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('share', 'question')),
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evidence_key TEXT NOT NULL,
  covered_from_ms INTEGER NOT NULL,
  covered_to_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done')),
  created_at INTEGER NOT NULL,
  UNIQUE (meeting_id, kind, covered_to_ms)
);
CREATE INDEX IF NOT EXISTS idx_bot_posts_meeting ON interaction_bot_posts(meeting_id, seq);
