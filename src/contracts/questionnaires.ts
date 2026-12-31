/**
 * 问卷调查契约：前后端共用同一份校验与统计口径。
 *
 * - 管理员在控台「作业 → 问卷调查」用 AI（Token Plan）代写或手动编辑 → 发布；
 * - 已发布的问卷不可再编辑（题面、选项与顺序冻结），答案只存选项下标，统计口径唯一；
 * - 手机端提交后不可修改（一人一份，由 questionnaire_responses 的唯一约束兜底）。
 */

export type QuestionnaireQuestionType = 'single' | 'multi' | 'scale' | 'text';
export type QuestionnaireStatus = 'published' | 'withdrawn';
export type QuestionnaireSource = 'manual' | 'ai';

export const questionnaireQuestionTypes: readonly QuestionnaireQuestionType[] = ['single', 'multi', 'scale', 'text'];

export const questionnaireTypeLabels: Record<QuestionnaireQuestionType, string> = {
  single: '单选',
  multi: '多选',
  scale: '评分',
  text: '简答',
};

export const questionnaireLimits = {
  titleLength: 60,
  descriptionLength: 200,
  questionsMin: 1,
  questionsMax: 12,
  aiQuestionsMin: 3,
  aiQuestionsMax: 12,
  aiQuestionsDefault: 6,
  questionTitleLength: 100,
  optionLength: 40,
  optionsMin: 2,
  optionsMax: 6,
  scaleMin: 1,
  scaleMax: 5,
  scaleLabelLength: 12,
  textLengthMin: 10,
  textLengthMax: 1000,
  textLengthDefault: 200,
  noteLength: 80,
  durationMsMax: 3_600_000,
  responseBodyMaxBytes: 64 * 1024,
} as const;

export interface QuestionnaireQuestion {
  id: string;
  type: QuestionnaireQuestionType;
  title: string;
  required: boolean;
  /** single / multi：选项文案（发布后冻结）。 */
  options?: string[];
  /** scale：固定 1–5 分。 */
  scaleMin?: number;
  scaleMax?: number;
  scaleMinLabel?: string;
  scaleMaxLabel?: string;
  /** text：最多字数。 */
  maxLength?: number;
}

export interface QuestionnaireDraft {
  title: string;
  description: string;
  questions: QuestionnaireQuestion[];
}

export interface QuestionnaireAiMeta {
  model: string;
  promptVersion: string;
  topic: string;
}

export interface QuestionnaireSummary {
  id: string;
  title: string;
  description: string;
  source: QuestionnaireSource;
  status: QuestionnaireStatus;
  publishedAt: number;
  withdrawnAt: number | null;
  responseCount: number;
  questionCount: number;
}

export interface QuestionnairePublicItem {
  id: string;
  title: string;
  questionCount: number;
  publishedAt: number;
}

export interface ParticipantQuestionnaireState {
  bound: boolean;
  items: QuestionnairePublicItem[];
  submittedIds: string[];
}

export interface QuestionnaireAnswer {
  questionId: string;
  /** single: 选项下标；multi: 选项下标数组；scale: 分值整数；text: 文本。 */
  value: number | number[] | string;
}

export interface QuestionnaireAnswerInput {
  questionId: string;
  value: unknown;
}

export interface QuestionnaireDetail {
  id: string;
  title: string;
  description: string;
  questions: QuestionnaireQuestion[];
  submitted: boolean;
  submittedAt?: number;
  /** 本人已提交时的作答回显（不可修改）。 */
  answers?: QuestionnaireAnswer[];
}

export interface QuestionnaireOptionStat {
  label: string;
  count: number;
  percent: number;
}

export interface QuestionnaireScaleBucket {
  value: number;
  count: number;
  percent: number;
}

export interface QuestionnaireTextAnswer {
  name: string;
  className: string;
  text: string;
  submittedAt: number;
}

export interface QuestionnaireQuestionStat {
  questionId: string;
  ordinal: number;
  type: QuestionnaireQuestionType;
  title: string;
  required: boolean;
  answered: number;
  unanswered: number;
  /** single / multi：按选项顺序，0 票也列出。 */
  options?: QuestionnaireOptionStat[];
  /** multi：人均选几项。 */
  averageSelected?: number;
  /** scale：均分（无人作答为 null）与 5→1 分布。 */
  average?: number | null;
  distribution?: QuestionnaireScaleBucket[];
  /** text：全部原文（提交时间倒序）。 */
  answers?: QuestionnaireTextAnswer[];
}

export interface QuestionnaireRosterSubmitted {
  name: string;
  className: string;
  submittedAt: number;
  durationMs: number;
}

export interface QuestionnaireRosterMissing {
  name: string;
  className: string;
}

export interface QuestionnaireResults {
  questionnaire: {
    id: string;
    meetingId: string;
    title: string;
    description: string;
    status: QuestionnaireStatus;
    source: QuestionnaireSource;
    publishedAt: number;
    withdrawnAt: number | null;
  };
  total: number;
  rosterTotal: number;
  avgDurationMs: number;
  stats: QuestionnaireQuestionStat[];
  roster: {
    submitted: QuestionnaireRosterSubmitted[];
    missing: QuestionnaireRosterMissing[];
  };
}

export interface QuestionnaireValidationIssue {
  path: string;
  message: string;
}

export type QuestionnaireValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: QuestionnaireValidationIssue[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textLength(value: string): number {
  return [...value].length;
}

/** 去掉首尾空白并限制长度；非字符串返回空串。 */
export function cleanQuestionnaireText(value: unknown, maxLength?: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (maxLength === undefined) return trimmed;
  const chars = [...trimmed];
  return chars.length > maxLength ? chars.slice(0, maxLength).join('') : trimmed;
}

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
}

function newQuestionId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  // 浏览器旧环境兜底：与 UUID v4 同形状即可（只作前端 key / 服务端会重新生成）。
  const bytes = new Uint8Array(16);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const questionIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

function readOptions(value: unknown, label: string, errors: QuestionnaireValidationIssue[], path: string): string[] | null {
  if (!Array.isArray(value)) {
    errors.push({ path, message: `${label}至少需要 ${questionnaireLimits.optionsMin} 个选项。` });
    return null;
  }
  const cleaned: string[] = [];
  let invalid = false;
  for (const raw of value) {
    const option = cleanQuestionnaireText(raw);
    if (!option || textLength(option) > questionnaireLimits.optionLength || hasLineBreak(option) || hasControlChars(option)) {
      invalid = true;
      continue;
    }
    if (cleaned.includes(option)) continue;
    cleaned.push(option);
  }
  if (invalid) {
    errors.push({ path, message: `${label}每个选项需为 1–${questionnaireLimits.optionLength} 字。` });
  }
  if (cleaned.length < questionnaireLimits.optionsMin) {
    errors.push({ path, message: `${label}至少需要 ${questionnaireLimits.optionsMin} 个互不相同的选项。` });
  }
  if (cleaned.length > questionnaireLimits.optionsMax) {
    errors.push({ path, message: `${label}最多 ${questionnaireLimits.optionsMax} 个选项。` });
  }
  return cleaned;
}

/**
 * 校验并归一化问卷草稿：前端编辑器、AI 草稿验收与服务端发布共用。
 * 校验通过返回带 id 的规范化草稿；失败返回逐项错误（path 如 'title' / 'questions.0.options'）。
 */
export function validateQuestionnaireDraft(input: unknown): QuestionnaireValidationResult<QuestionnaireDraft> {
  const errors: QuestionnaireValidationIssue[] = [];
  if (!isRecord(input)) {
    return { ok: false, errors: [{ path: '', message: '问卷草稿格式无效。' }] };
  }

  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  let title = '';
  if (!rawTitle || textLength(rawTitle) > questionnaireLimits.titleLength ||
      hasLineBreak(rawTitle) || hasControlChars(rawTitle)) {
    errors.push({ path: 'title', message: `请填写 1–${questionnaireLimits.titleLength} 字的问卷标题（不能换行）。` });
  } else {
    title = rawTitle;
  }

  let description = '';
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== 'string') {
      errors.push({ path: 'description', message: `问卷说明不能超过 ${questionnaireLimits.descriptionLength} 字。` });
    } else {
      description = input.description.trim();
      if (textLength(description) > questionnaireLimits.descriptionLength || hasControlChars(description)) {
        errors.push({ path: 'description', message: `问卷说明不能超过 ${questionnaireLimits.descriptionLength} 字。` });
        description = [...description].slice(0, questionnaireLimits.descriptionLength).join('');
      }
    }
  }

  const rawQuestions = input.questions;
  const questions: QuestionnaireQuestion[] = [];
  if (!Array.isArray(rawQuestions)) {
    errors.push({ path: 'questions', message: '问卷至少需要 1 道题目。' });
  } else {
    if (rawQuestions.length < questionnaireLimits.questionsMin || rawQuestions.length > questionnaireLimits.questionsMax) {
      errors.push({
        path: 'questions',
        message: `问卷题目数量需为 ${questionnaireLimits.questionsMin}–${questionnaireLimits.questionsMax} 题。`,
      });
    }
    const seenIds = new Set<string>();
    rawQuestions.forEach((raw, index) => {
      const label = `第 ${index + 1} 题`;
      const base = `questions.${index}`;
      if (!isRecord(raw)) {
        errors.push({ path: base, message: `${label}格式无效。` });
        return;
      }
      const type = raw.type;
      if (type !== 'single' && type !== 'multi' && type !== 'scale' && type !== 'text') {
        errors.push({ path: `${base}.type`, message: `${label}的题型无效。` });
        return;
      }
      const questionTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
      if (!questionTitle || textLength(questionTitle) > questionnaireLimits.questionTitleLength ||
          hasControlChars(questionTitle)) {
        errors.push({
          path: `${base}.title`,
          message: `${label}题干需为 1–${questionnaireLimits.questionTitleLength} 字。`,
        });
      }
      if (raw.required !== undefined && typeof raw.required !== 'boolean') {
        errors.push({ path: `${base}.required`, message: `${label}的必答设置无效。` });
      }
      const required = raw.required !== false;

      let id = typeof raw.id === 'string' && questionIdPattern.test(raw.id) && !seenIds.has(raw.id)
        ? raw.id : newQuestionId();
      while (seenIds.has(id)) id = newQuestionId();
      seenIds.add(id);

      const question: QuestionnaireQuestion = { id, type, title: questionTitle, required };

      if (type === 'single' || type === 'multi') {
        const options = readOptions(raw.options, label, errors, `${base}.options`);
        if (options) question.options = options;
      } else if (type === 'scale') {
        const scaleMin = raw.scaleMin === undefined ? questionnaireLimits.scaleMin : raw.scaleMin;
        const scaleMax = raw.scaleMax === undefined ? questionnaireLimits.scaleMax : raw.scaleMax;
        if (scaleMin !== questionnaireLimits.scaleMin || scaleMax !== questionnaireLimits.scaleMax) {
          errors.push({ path: `${base}.scale`, message: `${label}评分固定为 1–5 分。` });
        }
        const minLabel = raw.scaleMinLabel === undefined || raw.scaleMinLabel === null ? '' : raw.scaleMinLabel;
        const maxLabel = raw.scaleMaxLabel === undefined || raw.scaleMaxLabel === null ? '' : raw.scaleMaxLabel;
        const readLabel = (value: unknown, key: string): string => {
          if (typeof value !== 'string') {
            errors.push({ path: `${base}.${key}`, message: `${label}两端标签各不超过 ${questionnaireLimits.scaleLabelLength} 字。` });
            return '';
          }
          const trimmed = value.trim();
          if (textLength(trimmed) > questionnaireLimits.scaleLabelLength || hasLineBreak(trimmed) || hasControlChars(trimmed)) {
            errors.push({ path: `${base}.${key}`, message: `${label}两端标签各不超过 ${questionnaireLimits.scaleLabelLength} 字。` });
            return [...trimmed].slice(0, questionnaireLimits.scaleLabelLength).join('');
          }
          return trimmed;
        };
        question.scaleMin = questionnaireLimits.scaleMin;
        question.scaleMax = questionnaireLimits.scaleMax;
        question.scaleMinLabel = readLabel(minLabel, 'scaleMinLabel');
        question.scaleMaxLabel = readLabel(maxLabel, 'scaleMaxLabel');
      } else {
        const rawLength = raw.maxLength === undefined ? questionnaireLimits.textLengthDefault : raw.maxLength;
        if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) ||
            rawLength < questionnaireLimits.textLengthMin || rawLength > questionnaireLimits.textLengthMax) {
          errors.push({
            path: `${base}.maxLength`,
            message: `${label}最多字数需在 ${questionnaireLimits.textLengthMin}–${questionnaireLimits.textLengthMax} 之间。`,
          });
          question.maxLength = questionnaireLimits.textLengthDefault;
        } else {
          question.maxLength = rawLength;
        }
      }

      questions.push(question);
    });
  }

  if (errors.length) return { ok: false, errors };
  if (textLength(title) > questionnaireLimits.titleLength || textLength(description) > questionnaireLimits.descriptionLength) {
    return { ok: false, errors: [{ path: 'title', message: '问卷标题或说明超出长度限制。' }] };
  }
  return { ok: true, value: { title, description, questions } };
}

function asOptionIndex(value: unknown, optionCount: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < optionCount ? value : null;
}

/**
 * 校验并归一化作答：必答齐全、选项下标在范围内且不重复、评分在 [min,max] 整数、简答 trim 后非空且不超长。
 * 返回只包含已作答题目的答案（按题目顺序）；未作答且非必答的题不返回。
 */
export function validateQuestionnaireAnswers(
  questions: readonly QuestionnaireQuestion[], rawAnswers: unknown,
): QuestionnaireValidationResult<QuestionnaireAnswer[]> {
  if (!Array.isArray(rawAnswers)) {
    return { ok: false, errors: [{ path: 'answers', message: '作答格式无效。' }] };
  }
  if (rawAnswers.length > questionnaireLimits.questionsMax * 2) {
    return { ok: false, errors: [{ path: 'answers', message: '作答内容超出问卷题量。' }] };
  }
  const byQuestion = new Map<string, unknown>();
  const known = new Set(questions.map(question => question.id));
  for (const entry of rawAnswers) {
    if (!isRecord(entry) || typeof entry.questionId !== 'string' || !known.has(entry.questionId)) {
      return { ok: false, errors: [{ path: 'answers', message: '提交的作答包含未知题目。' }] };
    }
    if (byQuestion.has(entry.questionId)) {
      return { ok: false, errors: [{ path: 'answers', message: '同一题不能重复提交作答。' }] };
    }
    byQuestion.set(entry.questionId, entry.value);
  }

  const errors: QuestionnaireValidationIssue[] = [];
  const answers: QuestionnaireAnswer[] = [];
  questions.forEach((question, index) => {
    const label = `第 ${index + 1} 题`;
    const path = `answers.${question.id}`;
    const has = byQuestion.has(question.id);
    const raw = byQuestion.get(question.id);

    if (question.type === 'single' || question.type === 'multi') {
      const optionCount = question.options?.length ?? 0;
      if (question.type === 'single') {
        if (raw === undefined || raw === null) {
          if (question.required) errors.push({ path, message: `${label}是必答题。` });
          return;
        }
        const picked = asOptionIndex(raw, optionCount);
        if (picked === null) {
          errors.push({ path, message: `${label}的选项无效。` });
          return;
        }
        answers.push({ questionId: question.id, value: picked });
        return;
      }
      if (raw === undefined || raw === null) {
        if (question.required) errors.push({ path, message: `${label}是必答题。` });
        return;
      }
      if (!Array.isArray(raw)) {
        errors.push({ path, message: `${label}的选项无效。` });
        return;
      }
      if (raw.length === 0) {
        if (question.required) errors.push({ path, message: `${label}是必答题。` });
        return;
      }
      const picked: number[] = [];
      for (const item of raw) {
        const indexValue = asOptionIndex(item, optionCount);
        if (indexValue === null || picked.includes(indexValue)) {
          errors.push({ path, message: `${label}的选项无效。` });
          return;
        }
        picked.push(indexValue);
      }
      picked.sort((a, b) => a - b);
      answers.push({ questionId: question.id, value: picked });
      return;
    }

    if (question.type === 'scale') {
      if (raw === undefined || raw === null) {
        if (question.required) errors.push({ path, message: `${label}是必答题。` });
        return;
      }
      const min = question.scaleMin ?? questionnaireLimits.scaleMin;
      const max = question.scaleMax ?? questionnaireLimits.scaleMax;
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
        errors.push({ path, message: `${label}需为 ${min}–${max} 的整数分。` });
        return;
      }
      answers.push({ questionId: question.id, value: raw });
      return;
    }

    // text
    if (raw === undefined || raw === null) {
      if (question.required) errors.push({ path, message: `${label}是必答题。` });
      return;
    }
    if (typeof raw !== 'string') {
      errors.push({ path, message: `${label}的作答格式无效。` });
      return;
    }
    const text = raw.trim();
    if (!text) {
      if (question.required) errors.push({ path, message: `${label}是必答题。` });
      return;
    }
    const maxLength = question.maxLength ?? questionnaireLimits.textLengthDefault;
    if (textLength(text) > maxLength) {
      errors.push({ path, message: `${label}最多 ${maxLength} 字。` });
      return;
    }
    if (hasControlChars(text)) {
      errors.push({ path, message: `${label}包含无效字符。` });
      return;
    }
    answers.push({ questionId: question.id, value: text });
    // has 仅用于可读性标记：未作答选答题已被上面分支 return。
    void has;
  });

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: answers };
}

/** 每题题号前缀，用于统计与导出：`1. 题干`。 */
export function questionnaireQuestionLabel(ordinal: number, title: string): string {
  return `${ordinal}. ${title}`;
}
