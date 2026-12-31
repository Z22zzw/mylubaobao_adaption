-- 高频问题语义评估（问题价值与意图）：每条提问分组代表一行，异步批量回填。
-- 无记录或 status='failed' 时大屏展示退回规则行为（完整上屏、按支持人数与先问在前），绝不伪造评分。
CREATE TABLE IF NOT EXISTS interaction_question_assessments (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  intent TEXT NOT NULL DEFAULT '',
  value INTEGER NOT NULL DEFAULT 0,
  topic TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, question_id)
) STRICT, WITHOUT ROWID;
