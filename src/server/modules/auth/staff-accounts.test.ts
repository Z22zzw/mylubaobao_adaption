import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPasswordDigest } from './local-admin-auth.ts';
import {
  normalizeStaffUsername, openStaffAccounts, StaffAccountError, staffAllowedRoute, staffMaxAgeSeconds,
} from './staff-accounts.ts';

function expectStaffError(fn: () => unknown, status: number, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof StaffAccountError && error.status === status && error.code === code);
}

test('常驻人员账号：登录名规范化、密码摘要不入返回、登录/停用/改密/删除与会话过期', () => {
  const db = new DatabaseSync(':memory:');
  let clock = 1_700_000_000_000;
  const store = openStaffAccounts(db, () => clock);

  assert.equal(normalizeStaffUsername(' Teacher.Wang '), 'teacher.wang');
  assert.equal(normalizeStaffUsername('admin'), null);
  assert.equal(normalizeStaffUsername('ab'), null);
  assert.equal(normalizeStaffUsername('张三'), null);

  expectStaffError(() => store.create({ name: '', username: 'teacher', password: 'password-1', role: 'staff' }), 400, 'INVALID_STAFF_NAME');
  expectStaffError(() => store.create({ name: '王老师', username: 'admin', password: 'password-1', role: 'staff' }), 400, 'INVALID_STAFF_USERNAME');
  expectStaffError(() => store.create({ name: '王老师', username: 'teacher', password: 'short', role: 'staff' }), 400, 'INVALID_STAFF_PASSWORD');
  expectStaffError(() => store.create({ name: '王老师', username: 'teacher', password: 'password-1', role: 'owner' }), 400, 'INVALID_STAFF_ROLE');
  expectStaffError(() => store.create({ name: '主讲李老师', username: 'speaker', password: 'speaker-pass-1', role: 'speaker' }), 400, 'INVALID_STAFF_ROLE');

  const teacher = store.create({ name: '王老师', username: 'Teacher.Wang', password: 'password-1', role: 'staff' });
  assert.equal(teacher.username, 'teacher.wang');
  assert.equal(teacher.role, 'staff');
  assert.equal(teacher.enabled, true);
  assert.equal('hash' in teacher || 'passwordHash' in teacher || 'salt' in teacher, false, '返回不含密码摘要');
  expectStaffError(() => store.create({ name: '李老师', username: 'teacher.wang', password: 'password-2', role: 'staff' }), 409, 'STAFF_USERNAME_TAKEN');

  const assistant = store.create({ name: '赵老师', username: 'assistant', password: 'password-2', role: 'staff' });
  assert.equal(store.list().length, 2);

  const wrong = store.login('teacher.wang', 'password-wrong');
  assert.equal(wrong, null);
  assert.equal(store.login('teacher.wang', 'password-1')?.account.id, teacher.id);
  const signedIn = store.login('teacher.wang', 'password-1');
  assert.ok(signedIn);
  assert.deepEqual(store.authenticate(signedIn.token), { id: teacher.id, name: '王老师', username: 'teacher.wang', role: 'staff' });
  assert.equal(store.authenticate('not-a-token'), null);
  const loginTime = clock;
  clock += 1_000;
  assert.equal(store.list().find(item => item.id === teacher.id)?.lastLoginAt, loginTime);

  // 停用立即撤销已有会话，且不能再用密码登录；重新启用后旧令牌仍无效，需要重新登录。
  const disabled = store.update(teacher.id, { enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal(store.authenticate(signedIn.token), null);
  assert.equal(store.login('teacher.wang', 'password-1'), null);
  store.update(teacher.id, { enabled: true });
  assert.equal(store.authenticate(signedIn.token), null);
  const afterEnable = store.login('teacher.wang', 'password-1');
  assert.ok(afterEnable);

  // 重置密码：旧会话与旧密码都失效，新密码可登录。
  store.update(teacher.id, { password: 'password-3' });
  assert.equal(store.authenticate(afterEnable.token), null);
  assert.equal(store.login('teacher.wang', 'password-1'), null);
  const afterReset = store.login('teacher.wang', 'password-3');
  assert.ok(afterReset);

  // 退出登录只撤销当前会话。
  const second = store.login('teacher.wang', 'password-3');
  assert.ok(second);
  store.logout(afterReset.token);
  assert.equal(store.authenticate(afterReset.token), null);
  assert.ok(store.authenticate(second.token));

  // 会话到期后失效。
  clock += staffMaxAgeSeconds * 1000 + 1;
  assert.equal(store.authenticate(second.token), null);

  expectStaffError(() => store.update('missing', { enabled: false }), 404, 'STAFF_NOT_FOUND');
  expectStaffError(() => store.update(teacher.id, {}), 400, 'INVALID_STAFF_PATCH');
  store.remove(assistant.id);
  assert.deepEqual(store.list().map(item => item.id), [teacher.id]);
  expectStaffError(() => store.remove(assistant.id), 404, 'STAFF_NOT_FOUND');
  db.close();
});

test('角色路由白名单：教务组可管理档案库，不能碰控台/设置/人员账号', () => {
  for (const [method, path] of [
    ['GET', '/api/students'], ['GET', '/api/students/s1/learner'], ['POST', '/api/students'],
    ['PATCH', '/api/students/s1'], ['DELETE', '/api/students/s1'], ['POST', '/api/imports/image'],
    ['POST', '/api/imports/i1/commit'], ['GET', '/api/assignment-stream'], ['GET', '/api/learner-stream'],
    ['GET', '/api/learner-roster/export'], ['GET', '/api/meetings'], ['GET', '/api/meetings/m1/materials'],
    ['GET', '/api/meetings/m1/minutes'], ['GET', '/api/meetings/m1/recording/audio'],
    ['GET', '/api/meetings/m1/interaction/questions'],
    ['HEAD', '/api/meetings/m1/export'], ['GET', '/api/meetings/m1/export'], ['GET', '/api/settings/preferences'],
    ['PATCH', '/api/settings/preferences'],
  ]) {
    assert.equal(staffAllowedRoute(method, path), true, method + ' ' + path + ' 应放行');
  }
  for (const [method, path] of [
    ['GET', '/api/staff-accounts'], ['POST', '/api/staff-accounts'], ['PATCH', '/api/staff-accounts/a1'],
    ['DELETE', '/api/staff-accounts/a1'], ['POST', '/api/meetings/m1/commands'], ['DELETE', '/api/meetings/m1'],
    ['POST', '/api/meetings/m1/minutes/retry'], ['GET', '/api/meetings/current'], ['GET', '/api/stage/pairing'],
    ['POST', '/api/stage/pairing'], ['GET', '/api/settings/captions'],
    ['GET', '/api/meetings/m1/interaction/feed'], ['GET', '/api/meetings/m1/interaction/display'],
    ['GET', '/api/meetings/current/interaction/questions'], ['POST', '/api/assignments'], ['PATCH', '/api/assignments/a1'],
    ['DELETE', '/api/assignments/a1'], ['DELETE', '/api/students/s1/learner/m1'],
  ]) {
    assert.equal(staffAllowedRoute(method, path), false, method + ' ' + path + ' 应拒绝');
  }
});

test('人员账号单端唯一：同一账号再次登录作废旧会话；历史主讲人账号拒绝登录（讲台仅限配对码）', () => {
  const db = new DatabaseSync(':memory:');
  const store = openStaffAccounts(db);
  const teacher = store.create({ name: '王老师', username: 'teacher', password: 'password-1', role: 'staff' });
  const first = store.login('teacher', 'password-1')!.token;
  const second = store.login('teacher', 'password-1')!.token;
  assert.equal(store.authenticate(first), null, '旧会话被新登录作废');
  assert.equal(store.authenticate(second)?.id, teacher.id);

  // 历史遗留的主讲人账号（库里已有）：校验密码后明确拒绝登录，既有会话也无法通过鉴权。
  const digest = createPasswordDigest('speaker-pass-1');
  db.prepare(`INSERT INTO staff_accounts (id, name, username, role, password_salt, password_hash, enabled, created_at, updated_at, last_login_at)
    VALUES ('legacy-speaker', '主讲李老师', 'legacy-speaker', 'speaker', ?, ?, 1, 1, 1, NULL)`).run(digest.salt, digest.hash);
  db.prepare(`INSERT INTO staff_sessions (token_hash, account_id, created_at, expires_at) VALUES ('legacy-hash', 'legacy-speaker', 1, 9999999999999)`).run();
  expectStaffError(() => store.login('legacy-speaker', 'speaker-pass-1'), 403, 'SPEAKER_PAIRING_ONLY');
  assert.equal(store.login('legacy-speaker', 'wrong-pass'), null, '密码错误仍按普通失败返回');
  assert.equal(store.authenticate(second)?.id, teacher.id);
  assert.equal(store.list().filter(item => item.role === 'speaker').length, 1, '历史账号仍可列在常驻人员里');
});
