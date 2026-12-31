import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../../app.ts';
import { createLocalAdminAuth } from '../auth/local-admin-auth.ts';

// 测试里断言任意 JSON 字段结构，放宽类型避免逐字段声明。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonBody = Record<string, any>;

/** 云端隔离实例：重启（重新发布）后公网入口与学生/随堂作业绑定是否保留。 */
test('cloud public entry restores after restart with student + classwork bindings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-restore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = join(dir, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  const databasePath = join(dir, 'mylubaobao.sqlite');
  const authPath = join(dir, 'admin-auth.json');
  const host = { host: 'meeting.example.com', origin: 'https://meeting.example.com' };
  const open = () => createApp({
    databasePath, distDirectory: dist, cloudMode: true, allowedHost: 'meeting.example.com',
    adminAuth: createLocalAdminAuth(authPath),
  });
  const caller = (app: ReturnType<typeof createApp>) => async (method: string, url: string,
    { cookie, token, payload }: { cookie?: string; token?: string; payload?: unknown } = {}) => {
    const headers: Record<string, string> = { ...host };
    if (cookie) headers.cookie = cookie;
    if (token) headers.authorization = `Bearer ${token}`;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const injector = app as unknown as {
      inject(input: { method: string; url: string; headers: Record<string, string>; payload?: unknown }):
        Promise<{ statusCode: number; body: string; headers: Record<string, unknown> }>;
    };
    const response = await injector.inject({ method, url, headers,
      ...(payload !== undefined ? { payload } : {}) });
    let body: unknown = null;
    try { body = JSON.parse(response.body); } catch { body = response.body; }
    return { status: response.statusCode, body: body as JsonBody, headers: response.headers };
  };

  let app = open();
  let call = caller(app);
  const setup = await call('POST', '/api/auth/setup', { payload: { password: 'restore-2026' } });
  assert.equal(setup.status, 200);
  const cookieOf = (headers: Record<string, unknown>) =>
    `mylubaobao_access=${/mylubaobao_access=([a-f0-9]+)/.exec(String(headers['set-cookie'] ?? ''))?.[1]}`;
  let cookie = cookieOf(setup.headers);

  const current = await call('GET', '/api/meetings/current', { cookie });
  let meeting = current.body;
  const command = async (action: string) => {
    const response = await call('POST', `/api/meetings/${meeting.id}/commands`, {
      cookie, payload: { action, expectedRevision: meeting.revision, requestId: randomUUID() },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    meeting = response.body;
  };
  await command('start');

  const student = await call('POST', '/api/students', {
    cookie, payload: { requestId: randomUUID(), values: { 姓名: '王五', 班级: '高一(2)班' } },
  });
  assert.equal(student.status, 201);
  const studentId = student.body.id ?? student.body.student?.id as string;

  const opened = await call('POST', `/api/meetings/${meeting.id}/interaction/public-entry`, {
    cookie, payload: { sharecode: 'RESTORE1' },
  });
  assert.equal(opened.status, 200);
  const invite = new URL(opened.body.entry.url as string).hash.slice(1);
  const entryVersion = opened.body.entry.qrVersion as string;

  const joined = await call('POST', '/api/participant/join', { payload: { invite } });
  const token = joined.body.token as string;
  assert.ok(token);
  const bound = await call('PUT', '/api/participant/student', { token, payload: { studentId } });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));

  const published = await call('POST', `/api/meetings/${meeting.id}/interaction/classwork/publication`, {
    cookie, payload: { entryVersion, title: '第一题', instructions: '完成课本 12 页' },
  });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  const publicationId = published.body.publication?.id ?? published.body.publications?.[0]?.id as string;
  assert.ok(publicationId);

  // 模拟重新发布：关闭进程，用同一数据库起新进程（内存状态全部丢失）。
  await app.close();
  app = open();
  call = caller(app);
  const login = await call('POST', '/api/auth/login', { payload: { password: 'restore-2026' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  cookie = cookieOf(login.headers);

  const snapshot = await call('GET', `/api/meetings/${meeting.id}/interaction/public-entry`, { cookie });
  assert.equal(snapshot.body.publicEntryOpen, true, '重启后自动恢复已开启的公网入口');
  assert.equal(snapshot.body.entry?.qrVersion, entryVersion, '二维码版本保持不变');

  const state = await call('GET', '/api/participant/state', { token });
  assert.equal(state.status, 200);
  assert.equal(state.body.classwork?.bound, true, '手机学生与随堂作业绑定在重启后仍有效');
  assert.ok(state.body.classwork?.publications?.some((item: { id: string }) => item.id === publicationId),
    '已发布作业在重启后仍对手机可见');
  assert.equal(state.body.student?.id, studentId, '学生身份绑定在重启后仍有效');

  // 主持人主动关闭入口后重启：不得自动恢复。
  const stopped = await call('DELETE', `/api/meetings/${meeting.id}/interaction/public-entry`, { cookie });
  assert.equal(stopped.status, 200);
  await app.close();
  app = open();
  call = caller(app);
  const loginAgain = await call('POST', '/api/auth/login', { payload: { password: 'restore-2026' } });
  cookie = cookieOf(loginAgain.headers);
  const closed = await call('GET', `/api/meetings/${meeting.id}/interaction/public-entry`, { cookie });
  assert.equal(closed.body.publicEntryOpen, false, '主动关闭的入口重启后保持关闭');
  await app.close();
});
