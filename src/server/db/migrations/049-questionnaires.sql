CREATE TABLE IF NOT EXISTS questionnaires (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('published', 'withdrawn')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai')),
  ai_meta_json TEXT,
  created_at INTEGER NOT NULL,
  published_at INTEGER NOT NULL,
  withdrawn_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_questionnaires_meeting ON questionnaires(meeting_id, published_at DESC);

CREATE TABLE IF NOT EXISTS questionnaire_questions (
  id TEXT PRIMARY KEY,
  questionnaire_id TEXT NOT NULL REFERENCES questionnaires(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('single', 'multi', 'scale', 'text')),
  title TEXT NOT NULL,
  required INTEGER NOT NULL DEFAULT 1,
  options_json TEXT,
  scale_min INTEGER,
  scale_max INTEGER,
  scale_min_label TEXT,
  scale_max_label TEXT,
  max_length INTEGER
);
CREATE INDEX IF NOT EXISTS idx_questionnaire_questions_form ON questionnaire_questions(questionnaire_id, ordinal);

CREATE TABLE IF NOT EXISTS questionnaire_responses (
  id TEXT PRIMARY KEY,
  questionnaire_id TEXT NOT NULL REFERENCES questionnaires(id) ON DELETE CASCADE,
  meeting_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  student_id TEXT,
  student_name TEXT NOT NULL,
  class_name TEXT NOT NULL DEFAULT '',
  submitted_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  UNIQUE (questionnaire_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_questionnaire_responses_form ON questionnaire_responses(questionnaire_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS questionnaire_answers (
  response_id TEXT NOT NULL REFERENCES questionnaire_responses(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (response_id, question_id)
);
