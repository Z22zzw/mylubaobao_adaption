import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  assignmentLimits, type AssignmentInput, type AssignmentMeetingOption, type AssignmentOptions, type AssignmentPage,
  type AssignmentRecord, type AssignmentStudentOption, type AssignmentSummary, type ClassworkPublication, type ParticipantClassworkPage,
  type ParticipantClassworkRecord,
} from '../../../contracts/assignments.ts';
import {
  submissionRosterPageSize, type SubmissionRosterPage, type SubmissionRosterStudent,
} from '../../../contracts/submission-roster.ts';
import type { AssignmentClassGroup, AssignmentExportRow, AssignmentStreamPage } from '../../../contracts/submission-export.ts';
import { submissionStreamPageSize } from '../../../contracts/submission-export.ts';
import { avatarForStudentId, type AvatarAsset } from '../../../contracts/avatars.ts';
import { readFieldValue, type StudentFieldRoles } from '../imports/student-field-roles.ts';

const pageSize = 30;
const inputFields = ['studentId', 'meetingId', 'title', 'body', 'submittedAt'];
const meetingPhase = `json_extract(state, '$.phase')`;
const meetingTitle = `COALESCE(json_extract(state, '$.topic'), '')`;
const eligibleMeeting = `(${meetingPhase} = 'ended' OR (is_current = 1 AND ${meetingPhase} IN ('running', 'paused')))`;
const columns = `a.id, a.revision, a.student_id AS studentId, a.meeting_id AS meetingId, a.meeting_title AS meetingTitle,
  a.title, a.submitted_at AS submittedAt, s.values_json AS values_json`;
const participantScope = `FROM participant_assignment_submissions p JOIN assignments a ON a.id = p.assignment_id
  WHERE p.meeting_id = $meetingId AND p.student_id = $studentId AND a.meeting_id = $meetingId AND a.student_id = $studentId`;
const publicationColumns = 'p.id, p.title, p.instructions, p.published_at AS publishedAt';
const clientUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class AssignmentError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly current?: AssignmentRecord;

  constructor(statusCode: number, code: string, message: string, current?: AssignmentRecord) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.current = current;
  }
}

function invalid(message: string): never {
  throw new AssignmentError(400, 'INVALID_REQUEST', message);
}

function publicationChanged(): never {
  throw new AssignmentError(409, 'CLASSWORK_PUBLICATION_CHANGED', '当前作业题目已更新或撤回，请核对后再操作。');
}

function transaction<T>(db: DatabaseSync, work: () => T, write = true): T {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function exactFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function pageOffset(page: number) {
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) {
    throw new AssignmentError(400, 'INVALID_PAGE', '作业档案页码无效。');
  }
  return offset;
}

function readTitle(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > assignmentLimits.titleLength ||
      /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    invalid(`请输入 1–${assignmentLimits.titleLength} 字符的作业标题。`);
  }
  return value.trim();
}

function readText(value: unknown, label: '作业正文' | '题目要求') {
  if (typeof value !== 'string' || !value.trim() || value.length > assignmentLimits.bodyLength ||
      /[\p{Cc}\p{Cs}]/u.test(value.replace(/\r\n|[\t\n]/g, ''))) {
    invalid(`请输入 1–${assignmentLimits.bodyLength} 字符的${label}。`);
  }
  return value;
}

function readInput(value: Record<string, unknown>): AssignmentInput {
  const { studentId, meetingId, submittedAt } = value;
  if (!validId(studentId) || (meetingId !== null && !validId(meetingId))) invalid('请选择有效的学生及会议。');
  const title = readTitle(value.title);
  const body = readText(value.body, '作业正文');
  const year = typeof submittedAt === 'number' ? new Date(submittedAt).getUTCFullYear() : NaN;
  if (typeof submittedAt !== 'number' || !Number.isSafeInteger(submittedAt) || !(year >= 1 && year <= 9999)) {
    invalid('请选择有效的提交日期和时间。');
  }
  return { studentId, meetingId, title, body, submittedAt };
}

export function createAssignmentStore(db: DatabaseSync, readRoles?: () => StudentFieldRoles) {
  const activeRoles = (): StudentFieldRoles => readRoles?.() ?? { name: '姓名', class: '班级' };
  const displayName = (valuesJson: unknown, role: 'name' | 'class') => {
    const values = typeof valuesJson === 'string' ? JSON.parse(valuesJson) as Record<string, unknown> : {};
    return readFieldValue(values, role, activeRoles());
  };
  const migration = readFileSync(new URL('../../db/migrations/010-assignments.sql', import.meta.url), 'utf8');
  const participantMigration = readFileSync(new URL('../../db/migrations/011-participant-assignment-submissions.sql', import.meta.url), 'utf8');
  const publicationMigration = readFileSync(new URL('../../db/migrations/015-classwork-publications.sql', import.meta.url), 'utf8');
  const multiplePublicationMigration = readFileSync(new URL('../../db/migrations/042-classwork-multiple-publications.sql', import.meta.url), 'utf8');
  transaction(db, () => {
    db.exec(migration);
    db.exec(participantMigration);
    db.exec(publicationMigration);
    db.exec(multiplePublicationMigration);
  });

  const count = db.prepare('SELECT COUNT(*) AS total FROM assignments');
  const summary = db.prepare(`SELECT ${columns} FROM assignments a JOIN students s ON s.id = a.student_id
    ORDER BY a.submitted_at DESC, a.ordinal DESC LIMIT ? OFFSET ?`);
  const studentSubmissions = db.prepare(`SELECT ${columns}, a.body FROM assignments a
    JOIN participant_assignment_submissions p ON p.assignment_id = a.id AND p.student_id = a.student_id
    JOIN students s ON s.id = a.student_id
    WHERE a.student_id = ? ORDER BY a.submitted_at DESC`);
  // 导出全量真实提交：只认 participant_assignment_submissions 关联表，一次取全部学生的正文。
  const exportSubmissions = db.prepare(`SELECT a.id AS id, s.values_json AS valuesJson, a.meeting_title AS meetingTitle,
    a.title, a.body, a.submitted_at AS submittedAt, p.student_id AS studentId, p.meeting_id AS meetingId
    FROM participant_assignment_submissions p
    JOIN assignments a ON a.id = p.assignment_id AND a.student_id = p.student_id
    JOIN students s ON s.id = p.student_id
    ORDER BY s.ordinal, a.submitted_at DESC`);
  // 档案库课堂作业分组：按课堂（会议）归并真实学生提交的数量与最近提交时间。
  const exportGroups = db.prepare(`SELECT p.meeting_id AS meetingId,
      COALESCE(MAX(NULLIF(TRIM(a.meeting_title), '')), '') AS meetingTitle,
      COUNT(*) AS count, MAX(a.submitted_at) AS lastSubmittedAt
    FROM participant_assignment_submissions p
    JOIN assignments a ON a.id = p.assignment_id
    GROUP BY p.meeting_id
    ORDER BY lastSubmittedAt DESC`);
  // 单条删除：只认 participant_assignment_submissions 关联的真实学生提交，并取所属会议是否为当前课程。
  const submissionOwner = db.prepare(`SELECT a.meeting_id AS meetingId, COALESCE(m.is_current, 0) AS isCurrent
    FROM participant_assignment_submissions p
    JOIN assignments a ON a.id = p.assignment_id
    LEFT JOIN meetings m ON m.id = a.meeting_id
    WHERE p.assignment_id = ?`);
  const deleteAssignment = db.prepare('DELETE FROM assignments WHERE id = ?');
  const record = db.prepare(`SELECT ${columns}, a.body FROM assignments a JOIN students s ON s.id = a.student_id WHERE a.id = ?`);
  const request = db.prepare('SELECT id, request_fingerprint AS fingerprint FROM assignments WHERE request_id = ?');
  const studentExists = db.prepare('SELECT 1 FROM active_students WHERE id = ?');
  const studentCount = db.prepare('SELECT COUNT(*) AS total FROM active_students');
  const students = db.prepare(`SELECT s.id, s.values_json AS values_json FROM active_students s
    ORDER BY s.ordinal DESC LIMIT ? OFFSET ?`);
  const meeting = db.prepare(`SELECT ${meetingTitle} AS title, ${eligibleMeeting} AS eligible,
    ${meetingPhase} AS phase, is_current AS isCurrent FROM meetings WHERE id = ?`);
  const meetingCount = db.prepare(`SELECT COUNT(*) AS total FROM meetings WHERE ${eligibleMeeting}`);
  const meetings = db.prepare(`SELECT id, ${meetingTitle} AS title, ${meetingPhase} AS phase, json_extract(state, '$.startedAt') AS startedAt
    FROM meetings WHERE ${eligibleMeeting} ORDER BY is_current DESC, json_extract(state, '$.endedAt') DESC, rowid DESC LIMIT ? OFFSET ?`);
  const insert = db.prepare(`INSERT INTO assignments (id, revision, student_id, meeting_id, meeting_title, title, body,
    submitted_at, request_id, request_fingerprint) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`UPDATE assignments SET revision = revision + 1, student_id = ?, meeting_id = ?, meeting_title = ?,
    title = ?, body = ?, submitted_at = ? WHERE id = ?`);
  // 档案库学生提交总览：学生取当前名单 active_students，提交只认手机端真实提交
  // （participant_assignment_submissions 关联表；后台手工 create 不写这张表）。
  const rosterStudents = db.prepare('SELECT id, values_json FROM active_students ORDER BY ordinal');
  const rosterStudentCount = db.prepare('SELECT COUNT(*) AS total FROM active_students');
  const rosterSubmissions = db.prepare(`SELECT p.student_id AS studentId, COUNT(*) AS submittedCount,
    MAX(a.submitted_at) AS lastSubmittedAt
    FROM participant_assignment_submissions p JOIN assignments a ON a.id = p.assignment_id
    GROUP BY p.student_id`);
  const participantRequest = db.prepare(`SELECT a.id, a.request_fingerprint AS fingerprint
    FROM participant_assignment_submissions p JOIN assignments a ON a.id = p.assignment_id
    WHERE p.meeting_id = ? AND p.student_id = ? AND p.client_submission_id = ?`);
  const insertParticipantRequest = db.prepare(`INSERT INTO participant_assignment_submissions
    (meeting_id, student_id, client_submission_id, assignment_id) VALUES (?, ?, ?, ?)`);
  const participantRecords = db.prepare(`SELECT a.id, a.title, a.body, a.submitted_at AS submittedAt ${participantScope}
    ORDER BY a.submitted_at DESC, a.ordinal DESC LIMIT $limit OFFSET $offset`);
  const participantCount = db.prepare(`SELECT COUNT(*) AS total ${participantScope}`);
  const activePublications = db.prepare(`SELECT ${publicationColumns} FROM classwork_publications p
    WHERE p.meeting_id = ? AND p.withdrawn_at IS NULL ORDER BY p.published_at DESC, p.rowid DESC`);
  // 当前学生已提交过的题目：只认手机端真实提交关联（后台手工录入不写关联表）。
  const submittedPublications = db.prepare(`SELECT DISTINCT ap.publication_id AS id
    FROM assignment_classwork_publications ap
    JOIN assignments a ON a.id = ap.assignment_id
    JOIN participant_assignment_submissions p ON p.assignment_id = ap.assignment_id
    WHERE a.meeting_id = ? AND p.meeting_id = ? AND p.student_id = ?`);
  const insertPublication = db.prepare(`INSERT INTO classwork_publications (id, meeting_id, title, instructions, published_at)
    VALUES (?, ?, ?, ?, ?)`);
  const withdrawPublication = db.prepare(`UPDATE classwork_publications SET withdrawn_at = ?
    WHERE meeting_id = ? AND id = ? AND withdrawn_at IS NULL`);
  const linkPublication = db.prepare(`INSERT INTO assignment_classwork_publications (assignment_id, publication_id) VALUES (?, ?)`);
  const assignmentPublication = db.prepare(`SELECT ${publicationColumns} FROM assignment_classwork_publications ap
    JOIN classwork_publications p ON p.id = ap.publication_id WHERE ap.assignment_id = ?`);

  function asSummary(row: Record<string, unknown>) {
    const { values_json, ...rest } = row;
    return {
      ...rest,
      studentName: displayName(values_json, 'name'),
      studentClass: displayName(values_json, 'class'),
    } as unknown as AssignmentSummary;
  }

  function detail(id: string): AssignmentRecord {
    if (!validId(id)) invalid('作业档案编号无效。');
    const row = record.get(id) as Record<string, unknown> | undefined;
    if (!row) throw new AssignmentError(404, 'NOT_FOUND', '找不到该作业档案。');
    const publication = assignmentPublication.get(id);
    return { ...asSummary(row), ...(publication ? { publication: { ...publication } } : {}) } as unknown as AssignmentRecord;
  }

  function readPublications(meetingId: string): ClassworkPublication[] {
    return (activePublications.all(meetingId) as unknown as ClassworkPublication[]).map(row => ({ ...row }));
  }

  function readPublication(meetingId: string): ClassworkPublication | undefined {
    return readPublications(meetingId)[0];
  }

  function submittedPublicationIds(meetingId: string, studentId: string): string[] {
    return (submittedPublications.all(meetingId, meetingId, studentId) as unknown as Array<{ id: string }>)
      .map(row => row.id);
  }

  function requirePublicationMeeting(meetingId: string) {
    const row = meeting.get(meetingId);
    if (row?.isCurrent !== 1) throw new AssignmentError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
    if (row.phase === 'paused') throw new AssignmentError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再操作。');
    if (row.phase !== 'running') throw new AssignmentError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
  }

  function hasStudent(id: string) {
    return validId(id) && studentExists.get(id) !== undefined;
  }

  function requireStudent(id: string) {
    if (!hasStudent(id)) throw new AssignmentError(404, 'STUDENT_NOT_FOUND', '找不到该学生档案。');
  }

  function titleForMeeting(id: string, participant = false) {
    const row = meeting.get(id);
    if (participant) {
      // 课间休息不接收提交：只有当前课程上课中（running）可写。
      if (row?.isCurrent !== 1) throw new AssignmentError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
      if (row.phase === 'paused') throw new AssignmentError(409, 'INTERACTION_PAUSED', '课间休息中，上课后再提交。');
      if (row.phase !== 'running') throw new AssignmentError(410, 'INTERACTION_ENDED', '本场互动入口已失效。');
    }
    if (!row) throw new AssignmentError(404, 'MEETING_NOT_FOUND', '找不到该场会议。');
    if (row.eligible !== 1) throw new AssignmentError(409, 'INVALID_MEETING', '请选择正在进行、已暂停或已结束的会议。');
    return row.title as string;
  }

  function add(input: AssignmentInput, requestId: string, fingerprint: string, participantTitle?: string) {
    const { studentId, meetingId, title, body, submittedAt } = input;
    if (meetingId === null) invalid('新增作业时请选择一场会议。');
    requireStudent(studentId);
    const originalTitle = participantTitle ?? titleForMeeting(meetingId);
    const id = randomUUID();
    insert.run(id, studentId, meetingId, originalTitle, title, body, submittedAt, requestId, fingerprint);
    return id;
  }

  function roster(page = 1): SubmissionRosterPage {
    const offset = pageOffset(page);
    const submissions = new Map<string, { submittedCount: number; lastSubmittedAt: number | null }>();
    for (const row of rosterSubmissions.all()) {
      const item = row as { studentId: string; submittedCount: number; lastSubmittedAt: number | null };
      submissions.set(item.studentId, {
        submittedCount: item.submittedCount,
        lastSubmittedAt: item.lastSubmittedAt,
      });
    }
    const items = (rosterStudents.all() as unknown as Array<{ id: string; values_json: string }>)
      .slice(offset, offset + submissionRosterPageSize)
      .map(row => {
        const submitted = submissions.get(row.id);
        return {
          studentId: row.id,
          name: displayName(row.values_json, 'name'),
          className: displayName(row.values_json, 'class'),
          submittedCount: submitted?.submittedCount ?? 0,
          lastSubmittedAt: submitted?.lastSubmittedAt ?? null,
        } as SubmissionRosterStudent;
      });
    return {
      items,
      total: rosterStudentCount.get()?.total as number,
      page,
      pageSize: submissionRosterPageSize,
    };
  }

  function exportList(studentId?: string, meetingId?: string): AssignmentExportRow[] {
    if (studentId !== undefined && !validId(studentId)) invalid('学生档案编号无效。');
    if (meetingId !== undefined && !validId(meetingId)) invalid('会议编号无效。');
    return transaction(db, () => (exportSubmissions.all() as unknown as Array<Record<string, unknown>>)
      .filter(row => studentId === undefined || row.studentId === studentId)
      .filter(row => meetingId === undefined || row.meetingId === meetingId)
      .map(row => ({
        id: row.id as string,
        meetingId: row.meetingId as string,
        name: displayName(row.valuesJson, 'name'),
        className: displayName(row.valuesJson, 'class'),
        meetingTitle: (row.meetingTitle as string) || '',
        title: row.title as string,
        body: row.body as string,
        submittedAt: row.submittedAt as number,
        avatar: avatarForStudentId(row.studentId as string) as AvatarAsset,
      })), false);
  }

  return {
    detail,
    hasStudent,
    readPublication,
    readPublications,
    submittedPublicationIds,
    roster,

    /**
     * 导出真实提交：studentId 限定学生，meetingId 限定会议，均省略时导出全部。
     * 大屏暂停/结束态按本场会议取卡片流，档案库卡片流走 exportPage 分页。
     */
    exportRows(studentId?: string, meetingId?: string): AssignmentExportRow[] {
      return exportList(studentId, meetingId);
    },

    /** 档案库卡片流分页：按提交时间倒序，含总数，无 500 条截断；meetingId 限定某一堂课堂。 */
    exportPage(page = 1, meetingId?: string): AssignmentStreamPage {
      const offset = (page - 1) * submissionStreamPageSize;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) {
        throw new AssignmentError(400, 'INVALID_PAGE', '提交记录页码无效。');
      }
      const rows = exportList(undefined, meetingId).sort((a, b) => b.submittedAt - a.submittedAt);
      return {
        items: rows.slice(offset, offset + submissionStreamPageSize),
        total: rows.length,
        page,
        pageSize: submissionStreamPageSize,
      };
    },

    /** 档案库课堂作业归档：按课堂分组，供「课堂列表 → 该堂学生提交」两级浏览。 */
    exportGroups(): AssignmentClassGroup[] {
      return transaction(db, () => (exportGroups.all() as unknown as Array<{
        meetingId: string; meetingTitle: string; count: number; lastSubmittedAt: number;
      }>).map(row => ({
        meetingId: row.meetingId,
        meetingTitle: row.meetingTitle || '',
        count: row.count,
        lastSubmittedAt: row.lastSubmittedAt,
      })), false);
    },

    /** 删除一条真实课堂作业提交；仅非当前课程的记录可删，关联表随外键级联清理。 */
    deleteSubmission(id: string) {
      if (!validId(id)) invalid('作业档案编号无效。');
      transaction(db, () => {
        const row = submissionOwner.get(id) as { meetingId: string | null; isCurrent: number } | undefined;
        if (!row) throw new AssignmentError(404, 'NOT_FOUND', '找不到这条课堂作业提交。');
        if (row.isCurrent === 1) throw new AssignmentError(409, 'RECORD_IN_PROGRESS', '本场结束后才能删除这条记录。');
        deleteAssignment.run(id);
      });
    },

    publishClasswork(meetingId: string, title: unknown, instructions: unknown, publishedAt: number): ClassworkPublication {
      // 同一场次可连续布置多条作业：不再要求先撤回上一条再发布。
      const publication = { id: randomUUID(), title: readTitle(title), instructions: readText(instructions, '题目要求'), publishedAt };
      return transaction(db, () => {
        requirePublicationMeeting(meetingId);
        insertPublication.run(publication.id, meetingId, publication.title, publication.instructions, publishedAt);
        return publication;
      });
    },

    withdrawClasswork(meetingId: string, publicationId: unknown, withdrawnAt: number) {
      if (typeof publicationId !== 'string' || !clientUuid.test(publicationId)) invalid('作业题目编号无效。');
      transaction(db, () => {
        requirePublicationMeeting(meetingId);
        if (!withdrawPublication.run(withdrawnAt, meetingId, publicationId).changes) publicationChanged();
      });
    },

    list(page = 1): AssignmentPage {
      const offset = pageOffset(page);
      return transaction(db, () => ({
        records: summary.all(pageSize, offset).map(row => asSummary(row as Record<string, unknown>)),
        total: count.get()?.total as number,
        page,
        pageSize,
      }), false);
    },

    listByStudent(studentId: string): AssignmentRecord[] {
      if (!validId(studentId)) invalid('学生档案编号无效。');
      return transaction(db, () => (studentSubmissions.all(studentId) as unknown as Array<Record<string, unknown>>)
        .map(row => asSummary(row) as unknown as AssignmentRecord), false);
    },

    options(studentPage = 1, meetingPage = 1): AssignmentOptions {
      const studentOffset = pageOffset(studentPage);
      const meetingOffset = pageOffset(meetingPage);
      return transaction(db, () => ({
        students: {
          items: students.all(pageSize, studentOffset).map(row => {
            const data = row as Record<string, unknown>;
            return {
              id: data.id as string,
              name: displayName(data.values_json, 'name'),
              className: displayName(data.values_json, 'class'),
            } as AssignmentStudentOption;
          }),
          total: studentCount.get()?.total as number,
          page: studentPage,
          pageSize,
        },
        meetings: {
          items: meetings.all(pageSize, meetingOffset).map(row => ({ ...row }) as unknown as AssignmentMeetingOption),
          total: meetingCount.get()?.total as number,
          page: meetingPage,
          pageSize,
        },
      }), false);
    },

    create(value: unknown): AssignmentRecord {
      if (!exactFields(value, [...inputFields, 'requestId']) || !validId(value.requestId)) invalid('作业新增请求格式无效。');
      const { requestId } = value;
      const input = readInput(value);
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      return transaction(db, () => {
        const previous = request.get(requestId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) {
            throw new AssignmentError(409, 'REQUEST_ID_REUSED', '这次请求已用于另一条作业，请重新提交。');
          }
          return detail(previous.id as string);
        }
        return detail(add(input, requestId, fingerprint));
      });
    },

    listParticipant(meetingId: string, studentId: string, page = 1): ParticipantClassworkPage {
      const offset = pageOffset(page);
      const scope = { $meetingId: meetingId, $studentId: studentId };
      return transaction(db, () => ({
        records: participantRecords.all({ ...scope, $limit: pageSize, $offset: offset })
          .map(row => ({ ...row }) as unknown as ParticipantClassworkRecord),
        total: participantCount.get(scope)?.total as number,
        page,
        pageSize,
      }), false);
    },

    createParticipant(meetingId: string, studentId: string, clientSubmissionId: string, title: unknown, body: unknown,
      submittedAt: number, publicationId?: unknown): { id: string } {
      if (!clientUuid.test(clientSubmissionId)) invalid('作业提交编号无效。');
      if (publicationId !== undefined && (typeof publicationId !== 'string' || !clientUuid.test(publicationId))) publicationChanged();
      const input = readInput({ meetingId, studentId, title, body, submittedAt });
      const contents = [input.title, input.body];
      if (publicationId !== undefined) contents.push(publicationId);
      const fingerprint = createHash('sha256').update(JSON.stringify(contents)).digest('hex');
      return transaction(db, () => {
        const originalTitle = titleForMeeting(meetingId, true);
        const previous = participantRequest.get(meetingId, studentId, clientSubmissionId);
        if (previous) {
          if (previous.fingerprint !== fingerprint) {
            throw new AssignmentError(409, 'REQUEST_ID_REUSED', '这次请求已用于另一条作业，请重新提交。');
          }
          return { id: previous.id as string };
        }
        // 多条作业并发时按题目编号精确匹配：必须指向当前仍有效的一道题，且标题与题目一致；
        // 没有任何在发题目时保留自由提交（不落题目关联）。
        const publications = readPublications(meetingId);
        let target: ClassworkPublication | undefined;
        if (publicationId === undefined) {
          if (publications.length) publicationChanged();
        } else {
          target = publications.find(item => item.id === publicationId);
          if (!target || input.title !== target.title) publicationChanged();
        }
        const id = add(input, `participant:${randomUUID()}`, fingerprint, originalTitle);
        insertParticipantRequest.run(meetingId, studentId, clientSubmissionId, id);
        if (target) linkPublication.run(id, target.id);
        return { id };
      });
    },

    patch(id: string, value: unknown): AssignmentRecord {
      if (!exactFields(value, [...inputFields, 'expectedRevision']) || typeof value.expectedRevision !== 'number' ||
          !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) invalid('作业修改请求或版本格式无效。');
      const { expectedRevision } = value;
      const { studentId, meetingId, title, body, submittedAt } = readInput(value);
      return transaction(db, () => {
        const current = detail(id);
        if (current.revision !== expectedRevision) {
          throw new AssignmentError(409, 'ASSIGNMENT_CONFLICT', '该作业已更新，请核对最新记录后再保存。', current);
        }
        if (meetingId === null && current.meetingId !== null) {
          throw new AssignmentError(409, 'INVALID_MEETING', '已关联会议的作业需要保留或重新选择会议。');
        }
        if (studentId !== current.studentId) requireStudent(studentId);
        const snapshot = meetingId !== null && meetingId !== current.meetingId ? titleForMeeting(meetingId) : current.meetingTitle;
        update.run(studentId, meetingId, snapshot, title, body, submittedAt, id);
        return detail(id);
      });
    },
  };
}
