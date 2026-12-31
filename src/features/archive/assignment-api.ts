import type {
  AssignmentOptions, AssignmentPage, AssignmentRecord, CreateAssignment, UpdateAssignment,
} from '../../contracts/assignments.ts';
import type { SubmissionRosterPage } from '../../contracts/submission-roster.ts';
import type {
  AssignmentClassGroup, AssignmentExportRow, AssignmentStreamPage, LearnerStreamPage,
} from '../../contracts/submission-export.ts';
import { downloadXlsx } from './download-xlsx.ts';

export class AssignmentRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const assignmentsPath = '/api/assignments';
const recordPath = (id: string) => assignmentsPath + '/' + encodeURIComponent(id);

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(path, {
    ...options,
    cache: 'no-store',
    signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new AssignmentRequestError(
      response.status,
      typeof error?.code === 'string' ? error.code : '',
      typeof error?.message === 'string' ? error.message : '操作失败，请重试。',
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

function json(method: 'POST' | 'PATCH', value: CreateAssignment | UpdateAssignment): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

export const assignmentApi = {
  list: (page = 1, signal?: AbortSignal) =>
    request<AssignmentPage>(assignmentsPath + '?page=' + page, { signal }),
  roster: (page = 1, signal?: AbortSignal) =>
    request<SubmissionRosterPage>('/api/assignment-roster?page=' + page, { signal }),
  byStudent: (studentId: string, signal?: AbortSignal) =>
    request<AssignmentRecord[]>('/api/assignment-roster/' + encodeURIComponent(studentId), { signal }),
  /** 档案库卡片流：真实提交按提交时间倒序分页；meetingId 限定某一堂课堂。 */
  stream: (page = 1, signal?: AbortSignal, meetingId?: string) =>
    request<AssignmentStreamPage>('/api/assignment-stream?page=' + page
      + (meetingId ? '&meetingId=' + encodeURIComponent(meetingId) : ''), { signal }),
  /** 档案库课堂作业归档：按课堂分组的提交份数与最近提交时间。 */
  classGroups: (signal?: AbortSignal) =>
    request<AssignmentClassGroup[]>('/api/assignment-stream/groups', { signal }),
  /** 大屏暂停/结束态：本场会议真实提交按时间倒序。 */
  meetingStream: (meetingId: string, signal?: AbortSignal) =>
    request<AssignmentExportRow[]>('/api/assignment-stream/' + encodeURIComponent(meetingId), { signal }),
  /** 档案库学习生卡片流：按更新时间倒序分页。 */
  learnerStream: (page = 1, signal?: AbortSignal) =>
    request<LearnerStreamPage>('/api/learner-stream?page=' + page, { signal }),
  /** 删除一条课堂作业提交（仅管理员，当前课程记录由服务端拒绝）。 */
  removeAssignment: (id: string) => request<void>(recordPath(id), { method: 'DELETE' }),
  /** 删除一条学习生记录（仅管理员，当前课程记录由服务端拒绝）。 */
  removeLearner: (studentId: string, meetingId: string) => request<void>(
    '/api/students/' + encodeURIComponent(studentId) + '/learner/' + encodeURIComponent(meetingId),
    { method: 'DELETE' },
  ),
  /** 导出 Excel：studentId 省略=全部学生，指定=单个学生。 */
  exportXlsx: (studentId?: string) => downloadXlsx(
    '/api/assignment-roster/export' + (studentId ? '?studentId=' + encodeURIComponent(studentId) : ''),
    '课堂作业.xlsx',
  ),
  detail: (id: string, signal?: AbortSignal) =>
    request<AssignmentRecord>(recordPath(id), { signal }),
  options: (studentPage = 1, meetingPage = 1, signal?: AbortSignal) =>
    request<AssignmentOptions>(assignmentsPath + '/options?' + new URLSearchParams({
      studentPage: String(studentPage), meetingPage: String(meetingPage),
    }), { signal }),
  create: (input: CreateAssignment) =>
    request<AssignmentRecord>(assignmentsPath, json('POST', input)),
  update: (id: string, input: UpdateAssignment) =>
    request<AssignmentRecord>(recordPath(id), json('PATCH', input)),
};

export function assignmentErrorMessage(error: unknown, fallback: string) {
  return error instanceof AssignmentRequestError ? error.message : fallback;
}
