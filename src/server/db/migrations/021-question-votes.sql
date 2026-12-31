-- 手机端对高频问题点赞：一场一人对一条问题最多一票。
CREATE TABLE IF NOT EXISTS interaction_question_votes (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, question_id, participant_id)
) STRICT, WITHOUT ROWID;

-- 点赞 revision 计数：点赞/取消点赞时自增，叠加到问题 sequence 上，
-- 让大屏快照轮询能感知点赞变化并刷新高频问题人数（无点赞时 revision 保持不变）。
CREATE TABLE IF NOT EXISTS interaction_vote_revisions (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID;
