-- 互动入口凭证与手机身份持久化。
-- 只要主持人没有主动关闭入口（DELETE entry / public-entry），同一会议重启后复用同一份
-- invite / qrVersion / url，手机 localStorage 里的 token 也能继续通过身份校验，不再掉线。

CREATE TABLE IF NOT EXISTS interaction_entries (
  scope TEXT NOT NULL CHECK (scope IN ('lan', 'public')),
  meeting_id TEXT NOT NULL,
  invite TEXT NOT NULL,
  qr_version TEXT NOT NULL,
  url TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  closed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, meeting_id)
) STRICT;

CREATE TABLE IF NOT EXISTS interaction_identities (
  scope TEXT NOT NULL CHECK (scope IN ('lan', 'public')),
  meeting_id TEXT NOT NULL,
  token_digest TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  profile TEXT,
  student_id TEXT,
  PRIMARY KEY (scope, meeting_id, token_digest)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS interaction_identities_by_meeting
  ON interaction_identities (scope, meeting_id);
