import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  questionnaireLimits,
  validateQuestionnaireAnswers,
  validateQuestionnaireDraft,
  type ParticipantQuestionnaireState,
  type QuestionnaireAiMeta,
  type QuestionnaireAnswer,
  type QuestionnaireDetail,
  type QuestionnaireDraft,
  type QuestionnaireOptionStat,
  type QuestionnaireQuestion,
  type QuestionnaireQuestionStat,
  type QuestionnaireQuestionType,
  type QuestionnaireResults,
  type QuestionnaireRosterSubmitted,
  type QuestionnaireSource,
  type QuestionnaireSummary,
} from '../../../contracts/questionnaires.ts';

export class QuestionnaireError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: { path: string; message: string }[];

  constructor(statusCode: number, code: string, message: string, details?: { path: string; message: string }[]) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface QuestionnaireRosterStudent {
  id: string;
  name: string;
  className: string;
}

export interface QuestionnaireSubmitter {
  participantId: string;
  studentId: string | null;
  name: string;
  className: string;
}

type QuestionnaireRow = {
  id: string;
  meeting_id: string;
  title: string;
  description: string;
  status: 'published' | 'withdrawn';
  source: QuestionnaireSource;
  ai_meta_json: string | null;
  created_at: number;
  published_at: number;
  withdrawn_at: number | null;
};

type QuestionRow = {
  id: string;
  questionnaire_id: string;
  ordinal: number;
  type: QuestionnaireQuestionType;
  title: string;
  required: number;
  options_json: string | null;
  scale_min: number | null;
  scale_max: number | null;
  scale_min_label: string | null;
  scale_max_label: string | null;
  max_length: number | null;
};

type ResponseRow = {
  id: string;
  questionnaire_id: string;
  meeting_id: string;
  participant_id: string;
  student_id: string | null;
  student_name: string;
  class_name: string;
  submitted_at: number;
  duration_ms: number;
};

type AnswerRow = {
  response_id: string;
  question_id: string;
  value_json: string;
};

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null || raw === '') return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function toQuestion(row: QuestionRow): QuestionnaireQuestion {
  const base: QuestionnaireQuestion = {
    id: row.id, type: row.type, title: row.title, required: row.required === 1,
  };
  if (row.type === 'single' || row.type === 'multi') {
    base.options = parseJson<string[]>(row.options_json, []);
  } else if (row.type === 'scale') {
    base.scaleMin = row.scale_min ?? questionnaireLimits.scaleMin;
    base.scaleMax = row.scale_max ?? questionnaireLimits.scaleMax;
    base.scaleMinLabel = row.scale_min_label ?? '';
    base.scaleMaxLabel = row.scale_max_label ?? '';
  } else {
    base.maxLength = row.max_length ?? questionnaireLimits.textLengthDefault;
  }
  return base;
}

function percent(count: number, total: number): number {
  return total > 0 ? Math.round(count / total * 100) : 0;
}

/** 统计作答快照：每道题按题型聚合，口径与导出共用。 */
export function aggregateQuestionnaireResults(
  questionnaire: QuestionnaireResults['questionnaire'],
  questions: QuestionnaireQuestion[],
  responses: ResponseRow[],
  answers: AnswerRow[],
  roster: QuestionnaireRosterStudent[],
): QuestionnaireResults {
  const total = responses.length;
  const byResponse = new Map(responses.map(response => [response.id, response]));
  const answersByQuestion = new Map<string, AnswerRow[]>();
  for (const answer of answers) {
    const list = answersByQuestion.get(answer.question_id) ?? [];
    list.push(answer);
    answersByQuestion.set(answer.question_id, list);
  }

  const stats: QuestionnaireQuestionStat[] = questions.map((question, index) => {
    const rows = (answersByQuestion.get(question.id) ?? []).filter(row => byResponse.has(row.response_id));
    const answered = rows.length;
    const base = {
      questionId: question.id,
      ordinal: index + 1,
      type: question.type,
      title: question.title,
      required: question.required,
      answered,
      unanswered: Math.max(0, total - answered),
    };

    if (question.type === 'single' || question.type === 'multi') {
      const options = question.options ?? [];
      const counts = options.map(() => 0);
      let selections = 0;
      for (const row of rows) {
        const value = parseJson<unknown>(row.value_json, null);
        if (question.type === 'single') {
          if (typeof value === 'number' && value >= 0 && value < options.length) counts[value] += 1;
        } else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === 'number' && item >= 0 && item < options.length && counts[item] !== undefined) {
              counts[item] += 1;
              selections += 1;
            }
          }
        }
      }
      const optionStats: QuestionnaireOptionStat[] = options.map((label, optionIndex) => ({
        label,
        count: counts[optionIndex] ?? 0,
        percent: percent(counts[optionIndex] ?? 0, answered),
      }));
      if (question.type === 'multi') {
        return {
          ...base,
          options: optionStats,
          averageSelected: answered > 0 ? Math.round(selections / answered * 10) / 10 : 0,
        };
      }
      return { ...base, options: optionStats };
    }

    if (question.type === 'scale') {
      const min = question.scaleMin ?? questionnaireLimits.scaleMin;
      const max = question.scaleMax ?? questionnaireLimits.scaleMax;
      const counts = new Map<number, number>();
      for (const row of rows) {
        const value = parseJson<unknown>(row.value_json, null);
        if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
          counts.set(value, (counts.get(value) ?? 0) + 1);
        }
      }
      let sum = 0;
      let valid = 0;
      for (const [value, count] of counts) {
        sum += value * count;
        valid += count;
      }
      const distribution = [];
      for (let value = max; value >= min; value -= 1) {
        const count = counts.get(value) ?? 0;
        distribution.push({ value, count, percent: percent(count, valid) });
      }
      return {
        ...base,
        answered: valid,
        unanswered: Math.max(0, total - valid),
        average: valid > 0 ? Math.round(sum / valid * 10) / 10 : null,
        distribution,
      };
    }

    const textAnswers = rows
      .map(row => {
        const response = byResponse.get(row.response_id)!;
        const value = parseJson<unknown>(row.value_json, '');
        return {
          name: response.student_name || '未署名',
          className: response.class_name,
          text: typeof value === 'string' ? value : '',
          submittedAt: response.submitted_at,
        };
      })
      .filter(item => item.text)
      .sort((a, b) => b.submittedAt - a.submittedAt);
    return { ...base, answered: textAnswers.length, unanswered: Math.max(0, total - textAnswers.length), answers: textAnswers };
  });

  const submitted: QuestionnaireRosterSubmitted[] = responses.map(response => ({
    name: response.student_name || '未署名',
    className: response.class_name,
    submittedAt: response.submitted_at,
    durationMs: response.duration_ms,
  }));
  const submittedStudentIds = new Set(responses.map(response => response.student_id).filter((id): id is string => !!id));
  const missing = roster
    .filter(student => !submittedStudentIds.has(student.id))
    .map(student => ({ name: student.name, className: student.className }));

  const avgDurationMs = total > 0
    ? Math.round(responses.reduce((sum, response) => sum + Math.max(0, response.duration_ms), 0) / total)
    : 0;

  return {
    questionnaire,
    total,
    rosterTotal: roster.length,
    avgDurationMs,
    stats,
    roster: { submitted, missing },
  };
}

export interface QuestionnaireExportRow {
  name: string;
  className: string;
  submittedAt: number;
  durationMs: number;
  values: Record<string, number | number[] | string>;
}

/** 统计 + 明细：导出工作簿与结果弹层共用同一份聚合结果。 */
export interface QuestionnaireExportTable {
  results: QuestionnaireResults;
  questions: QuestionnaireQuestion[];
  rows: QuestionnaireExportRow[];
}

export function createQuestionnaireStore(
  db: DatabaseSync,
  options: { roster?: () => QuestionnaireRosterStudent[] } = {},
) {
  const migration = readFileSync(new URL('../../db/migrations/049-questionnaires.sql', import.meta.url), 'utf8');
  transaction(db, () => { db.exec(migration); });

  const summarySql = `
    SELECT q.id, q.title, q.description, q.source, q.status, q.published_at AS publishedAt,
      q.withdrawn_at AS withdrawnAt,
      (SELECT COUNT(*) FROM questionnaire_responses r WHERE r.questionnaire_id = q.id) AS responseCount,
      (SELECT COUNT(*) FROM questionnaire_questions qq WHERE qq.questionnaire_id = q.id) AS questionCount
    FROM questionnaires q`;
  const listStmt = db.prepare(`${summarySql} WHERE q.meeting_id = ? ORDER BY q.published_at DESC, q.rowid DESC`);
  const summaryStmt = db.prepare(`${summarySql} WHERE q.id = ? AND q.meeting_id = ?`);
  const rowStmt = db.prepare('SELECT * FROM questionnaires WHERE id = ? AND meeting_id = ?');
  const insertQuestionnaire = db.prepare(
    `INSERT INTO questionnaires (id, meeting_id, title, description, status, source, ai_meta_json, created_at, published_at, withdrawn_at)
     VALUES (?, ?, ?, ?, 'published', ?, ?, ?, ?, NULL)`,
  );
  const insertQuestion = db.prepare(
    `INSERT INTO questionnaire_questions
      (id, questionnaire_id, ordinal, type, title, required, options_json, scale_min, scale_max, scale_min_label, scale_max_label, max_length)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const withdrawStmt = db.prepare(
    `UPDATE questionnaires SET status = 'withdrawn', withdrawn_at = ? WHERE id = ? AND meeting_id = ? AND status = 'published'`,
  );
  const questionsStmt = db.prepare('SELECT * FROM questionnaire_questions WHERE questionnaire_id = ? ORDER BY ordinal ASC');
  const publishedItemsStmt = db.prepare(`
    SELECT q.id, q.title, q.published_at AS publishedAt,
      (SELECT COUNT(*) FROM questionnaire_questions qq WHERE qq.questionnaire_id = q.id) AS questionCount
    FROM questionnaires q WHERE q.meeting_id = ? AND q.status = 'published'
    ORDER BY q.published_at DESC, q.rowid DESC`);
  const submittedIdsStmt = db.prepare(
    'SELECT questionnaire_id AS questionnaireId FROM questionnaire_responses WHERE meeting_id = ? AND participant_id = ? ORDER BY submitted_at DESC',
  );
  const ownResponseStmt = db.prepare(
    'SELECT id, submitted_at AS submittedAt FROM questionnaire_responses WHERE questionnaire_id = ? AND participant_id = ?',
  );
  const responseAnswersStmt = db.prepare(`
    SELECT a.question_id AS questionId, a.value_json AS valueJson
    FROM questionnaire_answers a JOIN questionnaire_responses r ON r.id = a.response_id
    WHERE r.id = ? ORDER BY a.rowid ASC`);
  const insertResponse = db.prepare(
    `INSERT INTO questionnaire_responses
      (id, questionnaire_id, meeting_id, participant_id, student_id, student_name, class_name, submitted_at, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertAnswer = db.prepare('INSERT INTO questionnaire_answers (response_id, question_id, value_json) VALUES (?, ?, ?)');
  const responsesStmt = db.prepare(
    'SELECT * FROM questionnaire_responses WHERE questionnaire_id = ? ORDER BY submitted_at DESC, rowid DESC',
  );
  const signatureStmt = db.prepare(`
    SELECT q.id, q.status,
      (SELECT COUNT(*) FROM questionnaire_responses r WHERE r.questionnaire_id = q.id) AS responseCount
    FROM questionnaires q WHERE q.meeting_id = ? ORDER BY q.published_at ASC, q.id ASC`);
  const answersForFormStmt = db.prepare(`
    SELECT a.response_id AS response_id, a.question_id AS question_id, a.value_json AS value_json
    FROM questionnaire_answers a JOIN questionnaire_responses r ON r.id = a.response_id
    WHERE r.questionnaire_id = ? ORDER BY a.rowid ASC`);

  function requirePublished(meetingId: string, questionnaireId: string): QuestionnaireRow {
    const row = rowStmt.get(questionnaireId, meetingId) as QuestionnaireRow | undefined;
    if (!row) throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '找不到这份问卷。');
    if (row.status !== 'published') {
      throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '这份问卷已撤回或不存在。');
    }
    return row;
  }

  return {
    list(meetingId: string): QuestionnaireSummary[] {
      const rows = listStmt.all(meetingId) as Array<Omit<QuestionnaireSummary, 'withdrawnAt'> & { withdrawnAt: number | null }>;
      return rows.map(row => ({
        id: row.id,
        title: row.title,
        description: row.description,
        source: row.source,
        status: row.status,
        publishedAt: row.publishedAt,
        withdrawnAt: row.withdrawnAt ?? null,
        responseCount: Number(row.responseCount ?? 0),
        questionCount: Number(row.questionCount ?? 0),
      }));
    },

    summary(meetingId: string, questionnaireId: string): QuestionnaireSummary | null {
      const row = summaryStmt.get(questionnaireId, meetingId) as (Omit<QuestionnaireSummary, 'withdrawnAt'> & { withdrawnAt: number | null }) | undefined;
      return row ? {
        id: row.id, title: row.title, description: row.description, source: row.source, status: row.status,
        publishedAt: row.publishedAt, withdrawnAt: row.withdrawnAt ?? null,
        responseCount: Number(row.responseCount ?? 0), questionCount: Number(row.questionCount ?? 0),
      } : null;
    },

    /**
     * 发布一份新问卷：先按共享契约校验（服务端不信任前端校验），再事务写入问卷与题目。
     * 已发布问卷不可变：不存在编辑接口，要改只能撤回后重新发布。
     */
    publish(meetingId: string, input: unknown, meta: { source: QuestionnaireSource; aiMeta?: QuestionnaireAiMeta | null } = { source: 'manual' }, now = Date.now()): QuestionnaireSummary {
      const validated = validateQuestionnaireDraft(input);
      if (!validated.ok) {
        throw new QuestionnaireError(400, 'INVALID_REQUEST', validated.errors[0]?.message ?? '问卷内容无效。', validated.errors);
      }
      const draft: QuestionnaireDraft = validated.value;
      const id = randomUUID();
      const publishedAt = now;
      const source: QuestionnaireSource = meta.source === 'ai' ? 'ai' : 'manual';
      const aiMetaJson = source === 'ai' && meta.aiMeta ? JSON.stringify(meta.aiMeta) : null;
      transaction(db, () => {
        insertQuestionnaire.run(id, meetingId, draft.title, draft.description, source, aiMetaJson, publishedAt, publishedAt);
        draft.questions.forEach((question, index) => {
          insertQuestion.run(
            randomUUID(), id, index + 1, question.type, question.title, question.required ? 1 : 0,
            question.options ? JSON.stringify(question.options) : null,
            question.type === 'scale' ? question.scaleMin ?? questionnaireLimits.scaleMin : null,
            question.type === 'scale' ? question.scaleMax ?? questionnaireLimits.scaleMax : null,
            question.type === 'scale' ? question.scaleMinLabel ?? '' : null,
            question.type === 'scale' ? question.scaleMaxLabel ?? '' : null,
            question.type === 'text' ? question.maxLength ?? questionnaireLimits.textLengthDefault : null,
          );
        });
      });
      const summary = summaryStmt.get(id, meetingId) as Omit<QuestionnaireSummary, 'withdrawnAt'> & { withdrawnAt: number | null };
      return {
        id: summary.id, title: summary.title, description: summary.description, source: summary.source,
        status: summary.status, publishedAt: summary.publishedAt, withdrawnAt: summary.withdrawnAt ?? null,
        responseCount: Number(summary.responseCount ?? 0), questionCount: Number(summary.questionCount ?? 0),
      };
    },

    withdraw(meetingId: string, questionnaireId: string, now = Date.now()): void {
      const result = withdrawStmt.run(now, questionnaireId, meetingId);
      if (Number(result.changes ?? 0) === 0) {
        throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '找不到这份已发布的问卷。');
      }
    },

    /** 实时推送签名：问卷发布/撤回/回收份数变化都会改变签名，手机长轮询据此立即推送新 state。 */
    signature(meetingId: string): string {
      const rows = signatureStmt.all(meetingId) as Array<{ id: string; status: string; responseCount: number }>;
      return rows.map(row => `${row.id}:${row.status}:${row.responseCount}`).join(',');
    },

    /**
     * 手机端状态：有已发布问卷时下发；未绑定名单返回 bound:false（手机显示绑定引导，与随堂作业一致），
     * 没有已发布问卷时返回 null（不显示入口）；已绑定返回已发布问卷与本人已提交编号。
     */
    participantState(meetingId: string, participantId: string, studentId: string | null): ParticipantQuestionnaireState | null {
      const items = (publishedItemsStmt.all(meetingId) as Array<{ id: string; title: string; publishedAt: number; questionCount: number }>)
        .map(item => ({ id: item.id, title: item.title, publishedAt: item.publishedAt, questionCount: Number(item.questionCount ?? 0) }));
      if (!studentId) return items.length ? { bound: false, items: [], submittedIds: [] } : null;
      const submittedIds = (submittedIdsStmt.all(meetingId, participantId) as Array<{ questionnaireId: string }>)
        .map(row => row.questionnaireId);
      return { bound: true, items, submittedIds };
    },

    /** 手机作答取题面（仅已发布）；已提交时附带本人作答用于只读回显。 */
    detailForParticipant(meetingId: string, questionnaireId: string, participantId: string): QuestionnaireDetail | null {
      const row = rowStmt.get(questionnaireId, meetingId) as QuestionnaireRow | undefined;
      if (!row || row.status !== 'published') return null;
      const questions = (questionsStmt.all(questionnaireId) as QuestionRow[]).map(toQuestion);
      const own = ownResponseStmt.get(questionnaireId, participantId) as { id: string; submittedAt: number } | undefined;
      const detail: QuestionnaireDetail = {
        id: row.id, title: row.title, description: row.description, questions,
        submitted: !!own,
      };
      if (own) {
        detail.submittedAt = own.submittedAt;
        detail.answers = (responseAnswersStmt.all(own.id) as Array<{ questionId: string; valueJson: string }>).map(item => ({
          questionId: item.questionId,
          value: parseJson<QuestionnaireAnswer['value']>(item.valueJson, ''),
        }));
      }
      return detail;
    },

    submit(
      meetingId: string,
      questionnaireId: string,
      submitter: QuestionnaireSubmitter,
      rawAnswers: unknown,
      durationMs: number,
      now = Date.now(),
    ): { id: string; submittedAt: number } {
      const row = requirePublished(meetingId, questionnaireId);
      const questions = (questionsStmt.all(row.id) as QuestionRow[]).map(toQuestion);
      const validated = validateQuestionnaireAnswers(questions, rawAnswers);
      if (!validated.ok) {
        throw new QuestionnaireError(400, 'INVALID_ANSWERS', validated.errors[0]?.message ?? '作答内容无效。', validated.errors);
      }
      const existing = ownResponseStmt.get(row.id, submitter.participantId) as { id: string } | undefined;
      if (existing) throw new QuestionnaireError(409, 'QUESTIONNAIRE_ALREADY_SUBMITTED', '你已经提交过这份问卷。');
      const id = randomUUID();
      const duration = typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? Math.max(0, Math.min(questionnaireLimits.durationMsMax, Math.round(durationMs))) : 0;
      const cleanName = submitter.name.trim().slice(0, 24);
      const cleanClass = submitter.className.trim().slice(0, 24);
      try {
        transaction(db, () => {
          insertResponse.run(id, row.id, meetingId, submitter.participantId, submitter.studentId, cleanName, cleanClass, now, duration);
          for (const answer of validated.value) {
            insertAnswer.run(id, answer.questionId, JSON.stringify(answer.value));
          }
        });
      } catch (error) {
        if (/UNIQUE|constraint/i.test(String((error as Error)?.message ?? ''))) {
          throw new QuestionnaireError(409, 'QUESTIONNAIRE_ALREADY_SUBMITTED', '你已经提交过这份问卷。');
        }
        throw error;
      }
      return { id, submittedAt: now };
    },

    /** 管理端/教务组结果：题目统计 + 提交名单 + 名单未提交（按当前学生名单实时比对）。 */
    results(questionnaireId: string): QuestionnaireResults {
      const row = db.prepare('SELECT * FROM questionnaires WHERE id = ?').get(questionnaireId) as QuestionnaireRow | undefined;
      if (!row) throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '找不到这份问卷。');
      const questions = (questionsStmt.all(row.id) as QuestionRow[]).map(toQuestion);
      const responses = responsesStmt.all(row.id) as ResponseRow[];
      const answers = answersForFormStmt.all(row.id) as AnswerRow[];
      const roster = options.roster?.() ?? [];
      return aggregateQuestionnaireResults({
        id: row.id, meetingId: row.meeting_id, title: row.title, description: row.description,
        status: row.status, source: row.source, publishedAt: row.published_at,
        withdrawnAt: row.withdrawn_at ?? null,
      }, questions, responses, answers, roster);
    },

    /** 导出用：统计口径与 results 完全一致，附一人一行的明细答案（按提交时间倒序）。 */
    exportTable(questionnaireId: string): QuestionnaireExportTable {
      const row = db.prepare('SELECT * FROM questionnaires WHERE id = ?').get(questionnaireId) as QuestionnaireRow | undefined;
      if (!row) throw new QuestionnaireError(404, 'QUESTIONNAIRE_NOT_FOUND', '找不到这份问卷。');
      const questions = (questionsStmt.all(row.id) as QuestionRow[]).map(toQuestion);
      const responses = responsesStmt.all(row.id) as ResponseRow[];
      const answers = answersForFormStmt.all(row.id) as AnswerRow[];
      const roster = options.roster?.() ?? [];
      const results = aggregateQuestionnaireResults({
        id: row.id, meetingId: row.meeting_id, title: row.title, description: row.description,
        status: row.status, source: row.source, publishedAt: row.published_at,
        withdrawnAt: row.withdrawn_at ?? null,
      }, questions, responses, answers, roster);
      const valuesByResponse = new Map<string, Record<string, number | number[] | string>>();
      for (const answer of answers) {
        const bucket = valuesByResponse.get(answer.response_id) ?? {};
        const value = parseJson<unknown>(answer.value_json, '');
        if (typeof value === 'string' || typeof value === 'number' || Array.isArray(value)) {
          bucket[answer.question_id] = value as number | number[] | string;
        }
        valuesByResponse.set(answer.response_id, bucket);
      }
      const rows: QuestionnaireExportRow[] = responses.map(response => ({
        name: response.student_name || '未署名',
        className: response.class_name,
        submittedAt: response.submitted_at,
        durationMs: response.duration_ms,
        values: valuesByResponse.get(response.id) ?? {},
      }));
      return { results, questions, rows };
    },
  };
}

export type QuestionnaireStore = ReturnType<typeof createQuestionnaireStore>;
