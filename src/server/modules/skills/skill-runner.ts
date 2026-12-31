import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  latestMeetingArchiveSkillId, meetingOverviewSkillId, skillNames, type LatestMeetingArchiveOverview,
  type MeetingOverview, type SkillDefinition, type SkillId, type SkillRun, type SkillRunPage,
} from '../../../contracts/skills.ts';
import { isChatId } from '../agent/chat-input.ts';

type ReadOverview<Output> = () => { meetingId: string; output: Output } | null;
type RunRow = Omit<SkillRun, 'status' | 'output' | 'error'> & (
  | { status: 'completed'; output: string; errorCode: null; errorMessage: null }
  | { status: 'failed'; output: null; errorCode: string; errorMessage: string }
);

const pageSize = 20;
const definitions: Record<SkillId, SkillDefinition> = {
  [meetingOverviewSkillId]: {
    id: meetingOverviewSkillId,
    name: skillNames[meetingOverviewSkillId],
    version: '1.0.0',
    description: '读取本场会议的主题、演讲人、状态和倒计时剩余时间。',
    input: [],
    output: [
      { name: 'topic', label: '主题', type: 'string' },
      { name: 'speaker', label: '演讲人', type: 'string' },
      { name: 'phase', label: '会议状态', type: 'string' },
      { name: 'remainingMs', label: '剩余毫秒', type: 'integer' },
    ],
    tools: ['读取当前会议状态'],
    permissions: ['只读本场会议基本信息'],
  },
  [latestMeetingArchiveSkillId]: {
    id: latestMeetingArchiveSkillId,
    name: skillNames[latestMeetingArchiveSkillId],
    version: '1.0.0',
    description: '读取最近一场已结束会议的基本信息和资料保存状态。',
    input: [],
    output: [
      { name: 'topic', label: '主题', type: 'string' },
      { name: 'speaker', label: '演讲人', type: 'string' },
      { name: 'startedAt', label: '开始时间', type: 'integer' },
      { name: 'endedAt', label: '结束时间', type: 'integer' },
      { name: 'recording', label: '录音状态', type: 'string' },
      { name: 'transcript', label: '逐字稿状态', type: 'string' },
      { name: 'minutes', label: '纪要状态', type: 'string' },
    ],
    tools: ['读取最近一场已结束会议和资料状态'],
    permissions: ['只读会议档案基本信息和资料保存状态'],
  },
};
const noMeeting = {
  [meetingOverviewSkillId]: { code: 'NO_CURRENT_MEETING', message: '当前还没有可读取的本场会议。' },
  [latestMeetingArchiveSkillId]: { code: 'NO_ARCHIVED_MEETING', message: '当前还没有已结束的会议档案。' },
};
const columns = `id, request_id AS requestId, skill_id AS skillId, skill_version AS skillVersion,
  conversation_id AS conversationId, meeting_id AS meetingId, created_at AS createdAt, duration_ms AS durationMs,
  status, output, error_code AS errorCode, error_message AS errorMessage`;

export class SkillError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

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

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRequest(value: unknown) {
  const fields = ['requestId', 'skillId', 'conversationId', 'input'];
  if (!isObject(value) || Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
    throw new SkillError(400, 'INVALID_SKILL_INPUT', '技能执行请求格式无效。');
  }
  const { requestId, skillId, conversationId, input } = value;
  if (!isChatId(requestId) || !isChatId(conversationId) || typeof skillId !== 'string' || !skillId ||
      !isObject(input) || Object.keys(input).length !== 0) {
    throw new SkillError(400, 'INVALID_SKILL_INPUT', '请提供有效的执行编号、会话编号和空输入对象。');
  }
  if (skillId !== meetingOverviewSkillId && skillId !== latestMeetingArchiveSkillId) {
    throw new SkillError(404, 'SKILL_NOT_FOUND', '找不到该技能。');
  }
  return { requestId, skillId, conversationId } as const;
}

function asRun(row: RunRow): SkillRun {
  const { skillId, status, output, errorCode, errorMessage, ...metadata } = row;
  if (status === 'failed') return { ...metadata, skillId, status, output: null, error: { code: errorCode, message: errorMessage } };
  if (skillId === meetingOverviewSkillId) return { ...metadata, skillId, status, output: JSON.parse(output) as MeetingOverview, error: null };
  return { ...metadata, skillId, status, output: JSON.parse(output) as LatestMeetingArchiveOverview, error: null };
}

function requestConflict(): never {
  throw new SkillError(409, 'REQUEST_ID_CONFLICT', '该请求编号已用于其他技能执行，请重新发起。');
}

export function createSkillRunner(db: DatabaseSync, readOverview: ReadOverview<MeetingOverview>,
  readLatestArchive: ReadOverview<LatestMeetingArchiveOverview>) {
  const migration = readFileSync(new URL('../../db/migrations/009-skill-runs.sql', import.meta.url), 'utf8');
  transaction(db, () => db.exec(migration));

  const conversationExists = db.prepare('SELECT 1 FROM chat_conversations WHERE id = ?');
  const touchConversation = db.prepare('UPDATE chat_conversations SET updated_at = MAX(updated_at, ?) WHERE id = ?');
  const byRequest = db.prepare(`SELECT ${columns} FROM skill_runs WHERE request_id = ?`);
  const removedRequest = db.prepare('SELECT conversation_id AS conversationId FROM skill_run_removed_requests WHERE request_id = ?');
  const history = db.prepare(`SELECT ${columns} FROM skill_runs ORDER BY ordinal DESC LIMIT ? OFFSET ?`);
  const conversationHistory = db.prepare(`SELECT ${columns} FROM skill_runs WHERE conversation_id = ? ORDER BY ordinal DESC LIMIT ? OFFSET ?`);
  const insert = db.prepare(`
    INSERT INTO skill_runs (id, request_id, skill_id, skill_version, conversation_id, meeting_id,
      created_at, duration_ms, status, output, error_code, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function requireConversation(id: unknown): asserts id is string {
    if (!isChatId(id)) throw new SkillError(400, 'INVALID_SKILL_INPUT', '会话编号无效。');
    if (!conversationExists.get(id)) throw new SkillError(404, 'CONVERSATION_NOT_FOUND', '找不到该对话。');
  }

  function readSkill(skillId: SkillId) {
    if (skillId === meetingOverviewSkillId) {
      const overview = readOverview();
      if (!overview) return null;
      const { topic, speaker, phase, remainingMs } = overview.output;
      return { skillId, meetingId: overview.meetingId, output: { topic, speaker, phase, remainingMs } } as const;
    }
    const archive = readLatestArchive();
    if (!archive) return null;
    const { topic, speaker, startedAt, endedAt, recording, transcript, minutes } = archive.output;
    return { skillId, meetingId: archive.meetingId, output: { topic, speaker, startedAt, endedAt, recording, transcript, minutes } } as const;
  }

  return {
    skills: () => Object.values(definitions),

    list(conversationId?: unknown, page = 1): SkillRunPage {
      const offset = (page - 1) * pageSize;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) {
        throw new SkillError(400, 'INVALID_PAGE', '技能记录页码无效。');
      }
      if (conversationId !== undefined) requireConversation(conversationId);
      const rows = conversationId === undefined
        ? history.all(pageSize + 1, offset)
        : conversationHistory.all(conversationId, pageSize + 1, offset);
      return { runs: (rows.slice(0, pageSize) as unknown as RunRow[]).map(asRun), hasMore: rows.length > pageSize, page };
    },

    run(value: unknown): SkillRun {
      const { requestId, skillId, conversationId } = parseRequest(value);
      return transaction(db, () => {
        requireConversation(conversationId);
        const previous = byRequest.get(requestId) as unknown as RunRow | undefined;
        if (previous) {
          if (previous.conversationId !== conversationId || previous.skillId !== skillId) requestConflict();
          return asRun(previous);
        }
        const removed = removedRequest.get(requestId);
        if (removed) {
          if (removed.conversationId !== conversationId) requestConflict();
          throw new SkillError(410, 'SKILL_RUN_REMOVED', '本次技能记录已随会议档案删除。');
        }

        const createdAt = Date.now();
        const startedAt = performance.now();
        let overview: ReturnType<typeof readSkill> = null;
        let failure = noMeeting[skillId];
        try {
          overview = readSkill(skillId);
        } catch {
          failure = { code: 'SKILL_EXECUTION_FAILED', message: '暂时无法' + skillNames[skillId] + '，请重试。' };
        }
        const metadata = {
          id: randomUUID(), requestId, skillVersion: definitions[skillId].version, conversationId,
          createdAt, durationMs: Math.round(performance.now() - startedAt),
        };
        const result: SkillRun = overview
          ? { ...metadata, ...overview, status: 'completed', error: null }
          : { ...metadata, skillId, meetingId: null, status: 'failed', output: null, error: failure };
        insert.run(result.id, requestId, skillId, result.skillVersion, conversationId, result.meetingId, createdAt,
          result.durationMs, result.status, result.output === null ? null : JSON.stringify(result.output),
          result.error?.code ?? null, result.error?.message ?? null);
        touchConversation.run(createdAt, conversationId);
        return result;
      });
    },
  };
}
