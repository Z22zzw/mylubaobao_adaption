-- 每场导播状态：默认可展示全部提问与心得，控台只记录置顶与隐藏清单。
-- pinned / hidden 为分组 id（提问同文本取首条 id，心得取自身 id）的 JSON 数组；revision 每次变化递增。

CREATE TABLE IF NOT EXISTS interaction_director (
  meeting_id TEXT PRIMARY KEY,
  pinned TEXT NOT NULL,
  hidden TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
