export type StaffRole = 'staff' | 'speaker';

export type StaffAccount = {
  id: string;
  name: string;
  username: string;
  role: StaffRole;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
};

export const staffRoleLabels: Record<StaffRole, string> = { staff: '教务组', speaker: '主讲人' };

export class StaffAccountRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
    ...options,
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
    throw new StaffAccountRequestError(
      response.status,
      typeof failure?.code === 'string' ? failure.code : '',
      typeof failure?.message === 'string' ? failure.message : '操作失败，请重试。',
    );
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function jsonBody(method: 'POST' | 'PATCH', value: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

export const staffAccountsApi = {
  list: () => request<StaffAccount[]>('/api/staff-accounts'),
  create: (input: { name: string; username: string; password: string; role: StaffRole }) =>
    request<StaffAccount>('/api/staff-accounts', jsonBody('POST', input)),
  update: (id: string, patch: { enabled?: boolean; password?: string }) =>
    request<StaffAccount>('/api/staff-accounts/' + encodeURIComponent(id), jsonBody('PATCH', patch)),
  remove: (id: string) => request<void>('/api/staff-accounts/' + encodeURIComponent(id), { method: 'DELETE' }),
};

export const staffAccountErrorText = (error: unknown, fallback: string) =>
  error instanceof StaffAccountRequestError ? error.message : fallback;
