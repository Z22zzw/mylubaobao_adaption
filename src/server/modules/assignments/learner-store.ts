import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  learnerFieldLength, type LearnerArchivePage, type LearnerSubmission, type LearnerValues,
} from '../../../contracts/learner.ts';
import {
  submissionRosterPageSize, type SubmissionRosterPage, type SubmissionRosterStudent,
} from '../../../contracts/submission-roster.ts';
import type { LearnerExportRow, LearnerStreamPage } from '../../../contracts/submission-export.ts';
import { submissionStreamPageSize } from '../../../contracts/submission-export.ts';
import { readFieldValue, type StudentFieldRoles } from '../imports/student-field-roles.ts';

const pageSize = 20;
const fields = ['learned', 'acquired', 'reflection'] as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Row = LearnerValues & { revision: number; updatedAt: number; requestId: string };
type ArchiveRow = Row & { meetingId: string; meetingTopic: string };

export class LearnerError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function invalid(message: string): never {
  throw new LearnerError(400, 'INVALID_LEARNER_REQUEST', message);
}

function exactFields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function readText(value: unknown) {
  if (typeof value !== 'string' || value.length > learnerFieldLength ||
      /[\p{Cc}\p{Cs}]/u.test(value.replace(/\r\n|[\t\n]/g, ''))) {
    invalid(`每项最多 ${learnerFieldLength} 个字符，请检查填写内容。`);
  }
  return value.replace(/\r\n/g, '\n').trim();
}

function readSave(value: unknown) {
  if (!exactFields(value, ['requestId', 'expectedRevision', 'values']) ||
      typeof value.requestId !== 'string' || !uuid.test(value.requestId) || !exactFields(value.values, fields)) {
    invalid('请检查学习生提交字段。');
  }
  const { requestId, expectedRevision, values } = value;
  if (expectedRevision !== null && (typeof expectedRevision !== 'number' ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) invalid('学习生记录版本无效。');
  const learned = readText(values.learned);
  const acquired = readText(values.acquired);
  const reflection = readText(values.reflection);
  if (!learned && !acquired && !reflection) invalid('请至少填写「学、习、生」中的一项。');
  return { requestId, expectedRevision, values: { learned, acquired, reflection } };
}

function submission({ learned, acquired, reflection, revision, updatedAt }: Row): LearnerSubmission {
  return { values: { learned, acquired, reflection }, revision, updatedAt };
}

export function createLearnerStore(db: DatabaseSync, now = Date.now, readRoles?: () => StudentFieldRoles) {
  db.exec(readFileSync(new URL('../../db/migrations/014-learner.sql', import.meta.url), 'utf8'));
  const student = db.prepare('SELECT 1 FROM students WHERE id = ?');
  const activeStudent = db.prepare('SELECT 1 FROM active_students WHERE id = ?');
  const meeting = db.prepare(`SELECT is_current AS isCurrent, json_extract(state, '$.phase') AS phase,
    json_extract(state, '$.topic') AS topic FROM meetings WHERE id = ?`);
  const select = db.prepare(`SELECT learned, acquired, reflection, revision, updated_at AS updatedAt, request_id AS requestId
    FROM learner_submissions WHERE student_id = ? AND meeting_id = ?`);
  const history = db.prepare(`SELECT meeting_id AS meetingId, meeting_topic AS meetingTopic,
    learned, acquired, reflection, revision, updated_at AS updatedAt, request_id AS requestId
    FROM learner_submissions WHERE student_id = ? ORDER BY updated_at DESC, meeting_id DESC LIMIT ? OFFSET ?`);
  // 学习生总览：学生取当前名单，提交只认 learner_submissions（仅手机端 save 可写）。
  const rosterStudents = db.prepare('SELECT id, values_json FROM active_students ORDER BY ordinal');
  const rosterStudentCount = db.prepare('SELECT COUNT(*) AS total FROM active_students');
  const rosterSubmissions = db.prepare(`SELECT student_id AS studentId, COUNT(*) AS submittedCount,
    MAX(updated_at) AS lastSubmittedAt FROM learner_submissions GROUP BY student_id`);
  // 导出全量真实提交的姓名/班级/会议主题：只认 learner_submissions，主题取提交时的快照。
  const exportSubmissions = db.prepare(`SELECT l.student_id AS studentId, s.values_json AS valuesJson,
    l.meeting_id AS meetingId, l.meeting_topic AS meetingTopic, l.learned, l.acquired, l.reflection,
    l.updated_at AS updatedAt
    FROM learner_submissions l JOIN students s ON s.id = l.student_id
    ORDER BY s.ordinal, l.updated_at DESC`);
  // 单条删除：按（学生, 会议）主键确认存在与所属会议是否为当前课程。
  const submissionOwner = db.prepare(`SELECT COALESCE(m.is_current, 0) AS isCurrent
    FROM learner_submissions l LEFT JOIN meetings m ON m.id = l.meeting_id
    WHERE l.student_id = ? AND l.meeting_id = ?`);
  const deleteSubmissionRow = db.prepare('DELETE FROM learner_submissions WHERE student_id = ? AND meeting_id = ?');
  const write = db.prepare(`INSERT INTO learner_submissions (
    student_id, meeting_id, meeting_topic, learned, acquired, reflection, revision, updated_at, request_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(student_id, meeting_id) DO UPDATE SET
    learned = excluded.learned, acquired = excluded.acquired, reflection = excluded.reflection,
    revision = excluded.revision, updated_at = excluded.updated_at, request_id = excluded.request_id`);

  function requireStudent(id: string, active = false) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) invalid('学生档案编号无效。');
    if (!(active ? activeStudent : student).get(id)) throw new LearnerError(404, 'STUDENT_NOT_FOUND', '找不到该学生档案。');
  }

  function find(meetingId: string, studentId: string) {
    return select.get(studentId, meetingId) as Row | undefined;
  }

  function roster(page = 1): SubmissionRosterPage {
    const offset = (page - 1) * submissionRosterPageSize;
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) invalid('学习生名单页码无效。');
    const roles = readRoles?.() ?? ({ name: '姓名', class: '班级' } as StudentFieldRoles);
    const submissions = new Map<string, { submittedCount: number; lastSubmittedAt: number | null }>();
    for (const row of rosterSubmissions.all()) {
      const item = row as { studentId: string; submittedCount: number; lastSubmittedAt: number | null };
      submissions.set(item.studentId, { submittedCount: item.submittedCount, lastSubmittedAt: item.lastSubmittedAt });
    }
    const items = (rosterStudents.all() as unknown as Array<{ id: string; values_json: string }>)
      .slice(offset, offset + submissionRosterPageSize)
      .map(row => {
        const values = typeof row.values_json === 'string' ? JSON.parse(row.values_json) as Record<string, unknown> : {};
        const submitted = submissions.get(row.id);
        return {
          studentId: row.id,
          name: readFieldValue(values, 'name', roles),
          className: readFieldValue(values, 'class', roles),
          submittedCount: submitted?.submittedCount ?? 0,
          lastSubmittedAt: submitted?.lastSubmittedAt ?? null,
        } as SubmissionRosterStudent;
      });
    return {
      items,
      total: (rosterStudentCount.get() as { total: number }).total,
      page,
      pageSize: submissionRosterPageSize,
    };
  }

  function exportList(studentId?: string): LearnerExportRow[] {
    if (studentId !== undefined) requireStudent(studentId);
    const roles = readRoles?.() ?? ({ name: '姓名', class: '班级' } as StudentFieldRoles);
    return (exportSubmissions.all() as unknown as Array<Record<string, unknown>>)
      .filter(row => studentId === undefined || row.studentId === studentId)
      .map(row => {
        const values = typeof row.valuesJson === 'string' ? JSON.parse(row.valuesJson) as Record<string, unknown> : {};
        return {
          studentId: row.studentId as string,
          meetingId: row.meetingId as string,
          name: readFieldValue(values, 'name', roles),
          className: readFieldValue(values, 'class', roles),
          meetingTopic: (row.meetingTopic as string) || '',
          learned: (row.learned as string) || '',
          acquired: (row.acquired as string) || '',
          reflection: (row.reflection as string) || '',
          updatedAt: row.updatedAt as number,
        };
      });
  }

  return {
    read(meetingId: string, studentId: string): LearnerSubmission | null {
      const row = find(meetingId, studentId);
      return row ? submission(row) : null;
    },
    roster,

    /** 导出真实提交：不传 studentId 导出全部，传入则只导出该学生的提交。 */
    exportRows(studentId?: string): LearnerExportRow[] {
      return exportList(studentId);
    },

    /** 档案库卡片流分页：按更新时间倒序，含总数，无 500 条截断。 */
    exportPage(page = 1): LearnerStreamPage {
      const offset = (page - 1) * submissionStreamPageSize;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) invalid('提交记录页码无效。');
      const rows = exportList().sort((a, b) => b.updatedAt - a.updatedAt);
      return {
        items: rows.slice(offset, offset + submissionStreamPageSize),
        total: rows.length,
        page,
        pageSize: submissionStreamPageSize,
      };
    },

    /** 删除一条学习生记录；仅非当前课程的记录可删。 */
    deleteSubmission(studentId: string, meetingId: string) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(studentId)) invalid('学生档案编号无效。');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(meetingId)) invalid('会议编号无效。');
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = submissionOwner.get(studentId, meetingId) as { isCurrent: number } | undefined;
        if (!row) throw new LearnerError(404, 'RECORD_NOT_FOUND', '找不到这条学习生记录。');
        if (row.isCurrent === 1) throw new LearnerError(409, 'RECORD_IN_PROGRESS', '本场结束后才能删除这条记录。');
        deleteSubmissionRow.run(studentId, meetingId);
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },

    save(meetingId: string, studentId: string, raw: unknown): LearnerSubmission {
      const { requestId, expectedRevision, values } = readSave(raw);
      db.exec('BEGIN IMMEDIATE');
      try {
        requireStudent(studentId, true);
        const currentMeeting = meeting.get(meetingId);
        // 课间休息只读：学习生记录只在当前课程上课中（running）可保存。
        if (currentMeeting?.isCurrent !== 1) throw new LearnerError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
        if (currentMeeting.phase === 'paused') throw new LearnerError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再保存。');
        if (currentMeeting.phase !== 'running') throw new LearnerError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
        const current = find(meetingId, studentId);
        if (current?.requestId === requestId) {
          const previousRevision = current.revision === 1 ? null : current.revision - 1;
          if (previousRevision !== expectedRevision || fields.some(field => current[field] !== values[field])) {
            throw new LearnerError(409, 'LEARNER_REQUEST_CONFLICT', '这次提交编号已使用，请重新确认内容。');
          }
          db.exec('COMMIT');
          return submission(current);
        }
        if ((current?.revision ?? null) !== expectedRevision) {
          throw new LearnerError(409, 'LEARNER_REVISION_CONFLICT', '学习生已更新，请读取最新内容后再保存。');
        }
        const revision = (current?.revision ?? 0) + 1;
        const updatedAt = now();
        write.run(studentId, meetingId, String(currentMeeting.topic ?? ''), values.learned, values.acquired,
          values.reflection, revision, updatedAt, requestId);
        db.exec('COMMIT');
        return { values, revision, updatedAt };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },

    list(studentId: string, page: number): LearnerArchivePage {
      requireStudent(studentId);
      const offset = (page - 1) * pageSize;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) invalid('学习生档案页码无效。');
      const rows = history.all(studentId, pageSize + 1, offset) as unknown as ArchiveRow[];
      return {
        records: rows.slice(0, pageSize).map(row => ({ ...submission(row), meetingId: row.meetingId, meetingTopic: row.meetingTopic })),
        page, hasMore: rows.length > pageSize,
      };
    },
  };
}
