-- 用户自定义大屏布局方案：与会议解耦，跨课程持久，供放映方案卡片直接点选套用。
CREATE TABLE IF NOT EXISTS layout_schemes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  layout TEXT NOT NULL CHECK (json_type(layout) = 'object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
