-- 随堂作业支持同一场次多条并发发布：取消「每场仅一条未撤回」的唯一索引，
-- 保留按场次 + 发布时间倒序的普通索引供读取与展示使用。
DROP INDEX IF EXISTS classwork_publications_active_meeting;

CREATE INDEX IF NOT EXISTS classwork_publications_meeting_active
ON classwork_publications (meeting_id, published_at DESC) WHERE withdrawn_at IS NULL;
