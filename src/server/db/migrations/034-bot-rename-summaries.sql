-- 鲁宝宝：更名（历史学伴回复 / 欢迎 / 设置行同步为「鲁宝宝」）+ 阶段性课堂小结。
-- 阶段小结只落完成结果（done），生成中状态保存在服务端内存；同一场同一字幕区间至多一条。
UPDATE interaction_bot_settings SET name = '鲁宝宝' WHERE name = '小鲁同学';
UPDATE interaction_bot_replies SET author_name = '鲁宝宝' WHERE author_name = '小鲁同学';
UPDATE interaction_bot_welcomes SET author_name = '鲁宝宝' WHERE author_name = '小鲁同学';

CREATE TABLE IF NOT EXISTS interaction_bot_summaries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done')),
  from_ms INTEGER NOT NULL,
  to_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (meeting_id, to_ms)
) STRICT;
