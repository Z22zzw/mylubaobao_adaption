-- 2027-01-01 企业家共学活动：手机端评论幂等与环节结束自动草稿开关。
-- event_comments.client_message_id 与 event_screen_state.auto_reflection 两列
-- 由 event-store 按 PRAGMA 幂等补齐（同 012 约定，兼容老库）；此处放幂等索引。
CREATE UNIQUE INDEX IF NOT EXISTS event_comments_dedupe
  ON event_comments(meeting_id, client_message_id) WHERE client_message_id IS NOT NULL;
