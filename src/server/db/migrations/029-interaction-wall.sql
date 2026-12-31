-- 每场上墙清单：管理员在后台点选哪些提问 / 心得出现在演讲端大屏。
-- ids 为上墙顺序的问题 id 数组（JSON），revision 每次变化递增，供演讲端感知刷新。

CREATE TABLE IF NOT EXISTS interaction_walls (
  meeting_id TEXT PRIMARY KEY,
  ids TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
