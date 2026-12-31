import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

interface AdminCredential {
  salt: string;
  hash: string;
  sessionSecret: string;
  updatedAt: number;
}

const minPasswordLength = 8;
const maxPasswordLength = 128;
const keyLength = 64;

export class AdminAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function hashPassword(password: string, salt: Buffer) {
  return scryptSync(password, salt, keyLength);
}

/** 账号密码规则：8–128 位且不能全为空白；管理员与常驻人员共用同一套规则。 */
export function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= minPasswordLength && value.length <= maxPasswordLength
    && value.trim().length >= minPasswordLength;
}

/** 生成新的加盐 scrypt 摘要（十六进制存储）。 */
export function createPasswordDigest(password: string) {
  const salt = randomBytes(16);
  return { salt: salt.toString('hex'), hash: hashPassword(password, salt).toString('hex') };
}

/** 常量时间校验密码与已有摘要；摘要格式异常时一律视为不匹配。 */
export function verifyPasswordDigest(password: unknown, salt: string, hash: string): boolean {
  if (typeof password !== 'string' || password.length > maxPasswordLength ||
      !/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{128}$/.test(hash)) return false;
  const candidate = hashPassword(password, Buffer.from(salt, 'hex'));
  return timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

/** 本机单管理员凭据：首次设置密码，scrypt 加盐存本地文件，改密时轮换会话密钥。 */
export function createLocalAdminAuth(filePath: string) {
  let cache: AdminCredential | null = null;

  function read(): AdminCredential | null {
    if (cache) return cache;
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AdminCredential>;
      if (typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string' || typeof parsed.sessionSecret !== 'string') return null;
      if (!/^[0-9a-f]{32}$/.test(parsed.salt) || !/^[0-9a-f]{128}$/.test(parsed.hash) || !/^[0-9a-f]{64}$/.test(parsed.sessionSecret)) return null;
      cache = { salt: parsed.salt, hash: parsed.hash, sessionSecret: parsed.sessionSecret, updatedAt: parsed.updatedAt ?? 0 };
      return cache;
    } catch {
      return null;
    }
  }

  function write(credential: AdminCredential) {
    mkdirSync(dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(temp, JSON.stringify(credential), { mode: 0o600 });
    renameSync(temp, filePath);
    cache = credential;
  }

  function initialized() {
    return read() !== null;
  }

  function secret(): Buffer | null {
    const current = read();
    return current ? Buffer.from(current.sessionSecret, 'hex') : null;
  }

  function verify(password: unknown): boolean {
    const current = read();
    if (!current) return false;
    return verifyPasswordDigest(password, current.salt, current.hash);
  }

  function setup(password: unknown) {
    if (initialized()) throw new AdminAuthError(409, 'ALREADY_INITIALIZED', '管理员密码已设置。');
    if (!validPassword(password)) throw new AdminAuthError(400, 'INVALID_PASSWORD', '密码需为 8–128 位且不能全为空白。');
    const digest = createPasswordDigest(password);
    write({
      salt: digest.salt,
      hash: digest.hash,
      sessionSecret: randomBytes(32).toString('hex'),
      updatedAt: Date.now(),
    });
  }

  function changePassword(currentPassword: unknown, nextPassword: unknown) {
    if (!verify(currentPassword)) throw new AdminAuthError(401, 'UNAUTHORIZED', '原密码不正确。');
    if (!validPassword(nextPassword)) throw new AdminAuthError(400, 'INVALID_PASSWORD', '新密码需为 8–128 位且不能全为空白。');
    const digest = createPasswordDigest(nextPassword);
    write({
      salt: digest.salt,
      hash: digest.hash,
      sessionSecret: randomBytes(32).toString('hex'),
      updatedAt: Date.now(),
    });
  }

  /** 每次管理员登录轮换会话密钥：只保留最新一次登录，旧设备的 Cookie 立即失效（单端唯一）。 */
  function rotateSession() {
    const current = read();
    if (!current) throw new AdminAuthError(401, 'UNAUTHORIZED', '管理员密码尚未设置。');
    write({ ...current, sessionSecret: randomBytes(32).toString('hex'), updatedAt: Date.now() });
  }

  return { initialized, secret, verify, setup, changePassword, rotateSession };
}
