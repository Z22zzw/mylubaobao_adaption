import type {
  Student, StudentColumnLabel, StudentFieldRoles, StudentImportImageEdits, StudentImportPreview, StudentImportResult,
  StudentPage, StudentRosterClearResult, StudentRosterView,
} from '../../contracts/students.ts';
import type { LearnerArchivePage } from '../../contracts/learner.ts';
import type { SubmissionRosterPage } from '../../contracts/submission-roster.ts';
import { downloadXlsx } from './download-xlsx.ts';

export class StudentRequestError extends Error {
  readonly status: number;
  readonly current?: Student;
  readonly code?: string;
  constructor(status: number, message: string, current?: Student, code?: string) {
    super(message);
    this.status = status;
    this.current = current;
    this.code = code;
  }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
    ...options,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new StudentRequestError(response.status,
      typeof error?.message === 'string' ? error.message : '操作失败，请重试。', error?.current, error?.code);
  }
  return response.status === 204 ? undefined as T : response.json();
}

function json(method: 'POST' | 'PATCH' | 'DELETE', value: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

function uploadFile(file: File, signal?: AbortSignal): RequestInit {
  const timeout = AbortSignal.timeout(60_000);
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Import-Name': encodeURIComponent(file.name) },
    body: file,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  };
}

const studentUrl = (id: string) => '/api/students/' + encodeURIComponent(id);
const importUrl = (id: string) => '/api/imports/' + encodeURIComponent(id);

export const studentApi = {
  list: (page: number, view: StudentRosterView, signal?: AbortSignal) => request<StudentPage>(`/api/students?page=${page}&view=${view}`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  }),
  add: (requestId: string, values: Record<string, string>) =>
    request<Student>('/api/students', json('POST', { requestId, values })),
  update: (id: string, expectedRevision: number, values: Record<string, string>) =>
    request<Student>(studentUrl(id), json('PATCH', { expectedRevision, values })),
  renameColumn: (column: string, expectedLabel: string, label: string) =>
    request<StudentColumnLabel>('/api/students/columns', json('PATCH', { column, expectedLabel, label })),
  removeColumn: (column: string, expectedLabel: string) =>
    request<void>('/api/students/columns', json('DELETE', { column, expectedLabel })),
  setFieldRoles: (roles: StudentFieldRoles) =>
    request<StudentFieldRoles>('/api/students/field-roles', json('PATCH', roles)),
  remove: (id: string, expectedRevision: number) =>
    request<void>(studentUrl(id), json('DELETE', { expectedRevision })),
  clear: (expectedRosterVersion: number) =>
    request<StudentRosterClearResult>('/api/students', json('DELETE', { expectedRosterVersion })),
  learner: (id: string, page: number, signal: AbortSignal) => request<LearnerArchivePage>(`${studentUrl(id)}/learner?page=${page}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  }),
  learnerRoster: (page: number, signal?: AbortSignal) => request<SubmissionRosterPage>(`/api/learner-roster?page=${page}`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  }),
  learnerExport: (studentId?: string) => downloadXlsx(
    '/api/learner-roster/export' + (studentId ? '?studentId=' + encodeURIComponent(studentId) : ''),
    '学习生.xlsx',
  ),
  setAdmin: (studentId: string, admin: boolean) => request<{ studentId: string; admin: boolean }>(
    '/api/students/' + encodeURIComponent(studentId) + '/admin', json('PATCH', { admin }),
  ),
  upload: (file: File) => request<StudentImportPreview>('/api/imports', uploadFile(file)),
  uploadImage: (file: File, signal: AbortSignal) => request<StudentImportPreview>('/api/imports/image', uploadFile(file, signal)),
  cancelImport: (id: string) => request<void>(importUrl(id), { method: 'DELETE' }),
  commitImport: (id: string, sheetId: string, columnIds: string[], rowNumbers: number[], image?: StudentImportImageEdits) =>
    request<StudentImportResult>(importUrl(id) + '/commit', json('POST', { sheetId, columnIds, rowNumbers, ...(image && { image }) })),
};

export const studentErrorText = (error: unknown, fallback: string) =>
  error instanceof StudentRequestError ? error.message : fallback;
