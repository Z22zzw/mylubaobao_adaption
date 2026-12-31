import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { createPasswordDigest, validPassword, verifyPasswordDigest } from './local-admin-auth.ts';

export type StaffRole = 'staff' | 'speaker';

/** 对外返回的人员账号（不含密码摘要）；`staff` 即教务组，`speaker` 即主讲人。 */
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

export type StaffSessionAccount = Pick<StaffAccount, 'id' | 'name' | 'username' | 'role'>;

export const staffCookieName = 'mylubaobao_staff';
export const staffMaxAgeSeconds = 7 * 24 * 60 * 60;
export const staffRoleLabels: Record<StaffRole, string> = { staff: '教务组', speaker: '主讲人' };

export class StaffAccountError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 登录名统一小写并去掉首尾空白；3–24 位字母数字或 . _ -，`admin` 保留给管理员。 */
export function normalizeStaffUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const username = value.trim().toLowerCase();
  if (username === 'admin' || !/^[a-z0-9][a-z0-9._-]{2,23}$/.test(username)) return null;
  return username;
}

function hashToken(token: string) {
  return createHash('sha256').update('staff-session:' + token).digest('hex');
}

function accountFromRow(row: AccountRow): StaffAccount {
  return {
    id: row.id, name: row.name, username: row.username, role: row.role, enabled: row.enabled === 1,
    createdAt: row.createdAt, updatedAt: row.updatedAt, lastLoginAt: row.lastLoginAt,
  };
}

interface AccountRow {
  id: string; name: string; username: string; role: StaffRole; enabled: number;
  createdAt: number; updatedAt: number; lastLoginAt: number | null;
}

interface CredentialRow extends AccountRow { salt: string; hash: string }

interface SessionRow extends StaffSessionAccount { enabled: number; expiresAt: number }

const accountColumns = `id, name, username, role, enabled, created_at AS createdAt, updated_at AS updatedAt, last_login_at AS lastLoginAt`;

/**
 * 常驻人员账号：教务组与主讲人各自持有用户名和密码，账号存 SQLite，重启、换场、新会议都保留。
 * 会话令牌只在登录时下发一次，库里存哈希；停用、重置密码或删除会立即清掉该账号全部会话。
 */
export function openStaffAccounts(db: DatabaseSync, now = Date.now) {
  // 与讲台配对一致：延迟到首次使用再执行迁移，避免早于其他建表迁移。
  let statements: {
    list: StatementSync; byId: StatementSync; byUsername: StatementSync; insert: StatementSync;
    setEnabled: StatementSync; setPassword: StatementSync; removeAccount: StatementSync;
    deleteSessions: StatementSync; insertSession: StatementSync; deleteSession: StatementSync;
    purgeSessions: StatementSync; touchLogin: StatementSync; session: StatementSync;
    supersedeRole: StatementSync;
  } | null = null;

  function prepared() {
    if (statements) return statements;
    db.exec(readFileSync(new URL('../../db/migrations/032-staff-accounts.sql', import.meta.url), 'utf8'));
    statements = {
      list: db.prepare(`SELECT ${accountColumns} FROM staff_accounts ORDER BY created_at ASC, id ASC`),
      byId: db.prepare(`SELECT ${accountColumns} FROM staff_accounts WHERE id = ?`),
      byUsername: db.prepare(`SELECT ${accountColumns}, password_salt AS salt, password_hash AS hash FROM staff_accounts WHERE username = ?`),
      insert: db.prepare(`
        INSERT INTO staff_accounts (id, name, username, role, password_salt, password_hash, enabled, created_at, updated_at, last_login_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
      `),
      setEnabled: db.prepare('UPDATE staff_accounts SET enabled = ?, updated_at = ? WHERE id = ?'),
      setPassword: db.prepare('UPDATE staff_accounts SET password_salt = ?, password_hash = ?, updated_at = ? WHERE id = ?'),
      removeAccount: db.prepare('DELETE FROM staff_accounts WHERE id = ?'),
      deleteSessions: db.prepare('DELETE FROM staff_sessions WHERE account_id = ?'),
      insertSession: db.prepare('INSERT INTO staff_sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
      deleteSession: db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?'),
      purgeSessions: db.prepare('DELETE FROM staff_sessions WHERE expires_at <= ?'),
      touchLogin: db.prepare('UPDATE staff_accounts SET last_login_at = ? WHERE id = ?'),
      session: db.prepare(`
        SELECT a.id AS id, a.name AS name, a.username AS username, a.role AS role, a.enabled AS enabled, s.expires_at AS expiresAt
        FROM staff_sessions s JOIN staff_accounts a ON a.id = s.account_id
        WHERE s.token_hash = ?
      `),
      supersedeRole: db.prepare(`
        DELETE FROM staff_sessions
        WHERE token_hash != ? AND account_id IN (SELECT id FROM staff_accounts WHERE role = ?)
      `),
    };
    return statements;
  }

  function findAccount(id: unknown): StaffAccount {
    if (typeof id !== 'string' || !id) throw new StaffAccountError(404, 'STAFF_NOT_FOUND', '找不到这个人员账号。');
    const row = prepared().byId.get(id) as AccountRow | undefined;
    if (!row) throw new StaffAccountError(404, 'STAFF_NOT_FOUND', '找不到这个人员账号。');
    return accountFromRow(row);
  }

  return {
    list(): StaffAccount[] {
      return (prepared().list.all() as unknown as AccountRow[]).map(accountFromRow);
    },

    create(input: { name?: unknown; username?: unknown; password?: unknown; role?: unknown }): StaffAccount {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 24 || /[\u0000-\u001f\u007f]/.test(name)) {
        throw new StaffAccountError(400, 'INVALID_STAFF_NAME', '请填写 1–24 个字符的姓名。');
      }
      const username = normalizeStaffUsername(input.username);
      if (!username) {
        throw new StaffAccountError(400, 'INVALID_STAFF_USERNAME', '登录名需为 3–24 位字母、数字或 . _ -，且不能使用 admin。');
      }
      if (!validPassword(input.password)) {
        throw new StaffAccountError(400, 'INVALID_STAFF_PASSWORD', '密码需为 8–128 位且不能全为空白。');
      }
      if (input.role !== 'staff' && input.role !== 'speaker') {
        throw new StaffAccountError(400, 'INVALID_STAFF_ROLE', '请选择教务组或主讲人角色。');
      }
      const store = prepared();
      if (store.byUsername.get(username)) {
        throw new StaffAccountError(409, 'STAFF_USERNAME_TAKEN', '这个登录名已被使用。');
      }
      const id = randomUUID();
      const at = now();
      const digest = createPasswordDigest(input.password);
      store.insert.run(id, name, username, input.role, digest.salt, digest.hash, at, at);
      return findAccount(id);
    },

    update(id: unknown, patch: { enabled?: unknown; password?: unknown }): StaffAccount {
      const account = findAccount(id);
      const store = prepared();
      const hasEnabled = patch.enabled !== undefined;
      const hasPassword = patch.password !== undefined;
      if (!hasEnabled && !hasPassword) {
        throw new StaffAccountError(400, 'INVALID_STAFF_PATCH', '请提供要修改的启用状态或密码。');
      }
      if (hasEnabled && typeof patch.enabled !== 'boolean') {
        throw new StaffAccountError(400, 'INVALID_STAFF_PATCH', '启用状态格式无效。');
      }
      if (hasPassword && !validPassword(patch.password)) {
        throw new StaffAccountError(400, 'INVALID_STAFF_PASSWORD', '密码需为 8–128 位且不能全为空白。');
      }
      const at = now();
      if (hasEnabled) store.setEnabled.run(patch.enabled === true ? 1 : 0, at, account.id);
      if (hasPassword) {
        const digest = createPasswordDigest(patch.password as string);
        store.setPassword.run(digest.salt, digest.hash, at, account.id);
      }
      // 停用或改密后旧会话一律失效，必须用新密码重新登录。
      if ((hasEnabled && patch.enabled === false) || hasPassword) store.deleteSessions.run(account.id);
      return findAccount(account.id);
    },

    remove(id: unknown) {
      const account = findAccount(id);
      const store = prepared();
      store.deleteSessions.run(account.id);
      store.removeAccount.run(account.id);
    },

    /** 账号密码登录：停用账号与错误密码同样失败，不泄露账号是否存在。 */
    login(usernameInput: unknown, passwordInput: unknown): { account: StaffSessionAccount; token: string } | null {
      const username = normalizeStaffUsername(usernameInput);
      if (!username) return null;
      const store = prepared();
      const row = store.byUsername.get(username) as CredentialRow | undefined;
      if (!row || row.enabled !== 1) return null;
      if (!verifyPasswordDigest(passwordInput, row.salt, row.hash)) return null;
      const at = now();
      store.purgeSessions.run(at);
      // 一个人员账号同一时刻只允许一个端登录：新登录立即作废该账号此前的全部会话。
      store.deleteSessions.run(row.id);
      const token = randomBytes(24).toString('base64url');
      store.insertSession.run(hashToken(token), row.id, at, at + staffMaxAgeSeconds * 1000);
      store.touchLogin.run(at, row.id);
      return { account: { id: row.id, name: row.name, username: row.username, role: row.role }, token };
    },

    /** 让某一角色的账号会话全部下线（讲台互斥：配对成功时清掉此前登录的主讲人会话）。 */
    supersedeRole(role: StaffRole, keepToken?: string) {
      const keep = typeof keepToken === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(keepToken) ? hashToken(keepToken) : '';
      prepared().supersedeRole.run(keep, role);
    },

    authenticate(token: unknown): StaffSessionAccount | null {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
      const store = prepared();
      const row = store.session.get(hashToken(token)) as SessionRow | undefined;
      if (!row || row.enabled !== 1 || row.expiresAt <= now()) return null;
      return { id: row.id, name: row.name, username: row.username, role: row.role };
    },

    logout(token: unknown) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return;
      prepared().deleteSession.run(hashToken(token));
    },
  };
}

/**
 * 教务组会话允许访问的接口：档案库所需的学生档案读写/导入、学习生/课堂作业/会议记录只读与导出。
 * 不含控台命令、会议删除/纪要重试、系统设置与人员账号管理。
 */
export function staffAllowedRoute(method: string, pathname: string): boolean {
  if (method === 'GET') {
    if (pathname === '/api/settings/preferences') return true;
    if (pathname === '/api/students' || /^\/api\/students\/[^/]+\/learner$/.test(pathname)) return true;
    if (/^\/api\/imports\/[^/]+$/.test(pathname)) return true;
    if (/^\/api\/(?:assignment-roster|assignment-stream|learner-roster|learner-stream)(?:\/[^/]+)?$/.test(pathname)) return true;
    if (pathname === '/api/assignments' || pathname === '/api/assignments/options' || /^\/api\/assignments\/[^/]+$/.test(pathname)) return true;
    if (pathname === '/api/meetings') return true;
    // 问卷调查只读查阅与导出（写接口仍仅管理员）。
    if (/^\/api\/meetings\/[^/]+\/questionnaires$/.test(pathname)) return true;
    if (/^\/api\/questionnaires\/[^/]+\/(?:results|export)$/.test(pathname)) return true;
    // 会议档案里的「原始提问」只读列表；只放行具体已归档会议，不放 interaction 其他读写接口。
    const archivedQuestions = /^\/api\/meetings\/([^/]+)\/interaction\/questions$/.exec(pathname);
    if (archivedQuestions && archivedQuestions[1] !== 'current') return true;
    const meeting = /^\/api\/meetings\/([^/]+)(?:\/(materials|minutes(?:\/skips)?|export|recording\/audio))?$/.exec(pathname);
    return !!meeting && meeting[1] !== 'current';
  }
  if (method === 'HEAD') {
    return /^\/api\/meetings\/[^/]+\/(?:export|recording\/audio)$/.test(pathname)
      || /^\/api\/questionnaires\/[^/]+\/export$/.test(pathname);
  }
  if (method === 'PATCH') {
    return pathname === '/api/settings/preferences'
      || pathname === '/api/students/columns'
      || pathname === '/api/students/field-roles'
      || /^\/api\/students\/[^/]+$/.test(pathname)
      || /^\/api\/students\/[^/]+\/admin$/.test(pathname);
  }
  if (method === 'POST') {
    return pathname === '/api/students'
      || pathname === '/api/imports'
      || pathname === '/api/imports/image'
      || /^\/api\/imports\/[^/]+\/commit$/.test(pathname);
  }
  if (method === 'DELETE') {
    return pathname === '/api/students'
      || pathname === '/api/students/columns'
      || /^\/api\/students\/[^/]+$/.test(pathname)
      || /^\/api\/imports\/[^/]+$/.test(pathname);
  }
  return false;
}
