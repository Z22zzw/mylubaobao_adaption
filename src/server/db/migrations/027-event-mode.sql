-- 2027-01-01 企业家共学活动：环节、AI 共学感悟、大屏展示控制、评论与语义聚类。
-- 与普通会议记录分离，不改写原有 interaction_questions / meeting_caption_segments 语义。

CREATE TABLE IF NOT EXISTS event_segments (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) > 0),
  speaker TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'active', 'done')),
  started_at INTEGER,
  ended_at INTEGER,
  UNIQUE (meeting_id, sort_order)
) STRICT;

CREATE TABLE IF NOT EXISTS event_reflections (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  segment_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('segment', 'day')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'published')),
  content_json TEXT NOT NULL,
  source_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS event_screen_state (
  meeting_id TEXT PRIMARY KEY,
  active_segment_id TEXT,
  area TEXT NOT NULL DEFAULT 'both' CHECK (area IN ('interaction', 'summary', 'both')),
  featured_question_id TEXT,
  featured_reflection_id TEXT,
  show_captions INTEGER NOT NULL DEFAULT 0 CHECK (show_captions IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS event_comments (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL CHECK (length(text) > 0),
  created_at INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS event_question_clusters (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  segment_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  question_ids_json TEXT NOT NULL,
  participant_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS event_reflections_meeting ON event_reflections(meeting_id, created_at);
CREATE INDEX IF NOT EXISTS event_comments_target ON event_comments(meeting_id, target_id, created_at);
