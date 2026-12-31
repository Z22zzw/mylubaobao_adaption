import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdminAuthError, createLocalAdminAuth } from './local-admin-auth.ts';

test('本机管理员凭据只存哈希，改密轮换会话密钥', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-admin-auth-'));
  const filePath = join(directory, 'admin-auth.json');
  t.after(() => rm(directory, { recursive: true, force: true }));

  const auth = createLocalAdminAuth(filePath);
  assert.equal(auth.initialized(), false);
  assert.equal(auth.secret(), null);
  assert.equal(auth.verify('anything'), false);

  assert.throws(() => auth.setup('short'), (error: unknown) => error instanceof AdminAuthError && error.status === 400);
  assert.throws(() => auth.setup('        '), (error: unknown) => error instanceof AdminAuthError && error.status === 400);
  assert.equal(auth.initialized(), false);

  const password = 'first-password-2026';
  auth.setup(password);
  assert.equal(auth.initialized(), true);
  assert.equal(auth.verify(password), true);
  assert.equal(auth.verify('wrong-password'), false);
  const firstSecret = auth.secret()?.toString('hex');
  assert.ok(firstSecret && /^[0-9a-f]{64}$/.test(firstSecret));

  const raw = await readFile(filePath, 'utf8');
  assert.ok(!raw.includes(password), '凭据文件不得包含明文密码');
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);

  assert.throws(() => auth.setup('second-password-2026'), (error: unknown) => error instanceof AdminAuthError && error.status === 409);
  assert.throws(() => auth.changePassword('wrong-password', 'second-password-2026'),
    (error: unknown) => error instanceof AdminAuthError && error.status === 401);

  const second = 'second-password-2026';
  auth.changePassword(password, second);
  assert.equal(auth.verify(password), false);
  assert.equal(auth.verify(second), true);
  assert.notEqual(auth.secret()?.toString('hex'), firstSecret, '改密后旧会话密钥必须失效');
});
