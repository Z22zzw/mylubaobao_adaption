-- AI 学伴（课堂里的学生式机器人）：每场设置、提问回复、入场欢迎。
-- 只落最终结果（done / failed），生成中状态保存在服务端内存；UNIQUE 约束保证同一提问 / 同一参与者不重复生成。
CREATE TABLE IF NOT EXISTS interaction_bot_settings (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL DEFAULT '小鲁同学',
  welcome_enabled INTEGER NOT NULL DEFAULT 1,
  reply_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS interaction_bot_replies (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  question_sequence INTEGER NOT NULL,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (meeting_id, question_id)
) STRICT;

CREATE TABLE IF NOT EXISTS interaction_bot_welcomes (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, participant_id)
) STRICT;
