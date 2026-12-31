-- 举手提问（040）：手机举手 → 画布/控台按时间排队展示；入口「举手提问」开关持久化，重启保留。
-- 举手只用于课堂现场秩序：不写入提问、互动统计、纪要或档案（state 只表示队列状态）。
CREATE TABLE IF NOT EXISTS interaction_raises (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_avatar TEXT,
  raised_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'raised' CHECK (state IN ('raised', 'answered', 'cleared')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, participant_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS interaction_raises_queue
  ON interaction_raises (meeting_id, state, raised_at);

CREATE TABLE IF NOT EXISTS interaction_entry_settings (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  raise_enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
