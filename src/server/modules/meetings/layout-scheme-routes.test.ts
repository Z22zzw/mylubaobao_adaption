import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { defaultLayout } from '../../../contracts/layout.ts';
import { createMeetingArchiveService } from '../archives/meeting-archive-service.ts';
import { createAssetStore } from '../assets/asset-store.ts';
import { createLayoutSchemeStore, layoutSchemeLimits } from './layout-scheme-store.ts';
import { registerLayoutSchemeRoutes } from './layout-scheme-routes.ts';
import { registerMeetingRoutes } from './meeting-routes.ts';
import { createMeetingStore } from './meeting-service.ts';

test('布局方案 CRUD 校验重名、上限与跨重启持久，且仅保存大屏布局', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerLayoutSchemeRoutes(app, createLayoutSchemeStore(db));
  const layout = defaultLayout('display');
  layout.background.color = '#123456';

  assert.deepEqual((await app.inject('/api/layout-schemes')).json(), { schemes: [] });

  const invalid = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '', layout } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, 'INVALID_REQUEST');
  const badLayout = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '方案', layout: { width: 1 } } });
  assert.equal(badLayout.statusCode, 400);

  const created = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '  讲课主屏  ', layout } });
  assert.equal(created.statusCode, 201);
  const scheme = created.json().scheme;
  assert.equal(scheme.name, '讲课主屏');
  assert.equal(scheme.layout.background.color, '#123456');
  assert.equal(scheme.layout.surface, undefined, '存储的是 display 画布本身，不额外包双端结构');

  const duplicate = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '讲课主屏', layout } });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().code, 'LAYOUT_SCHEME_EXISTS');

  // 同一数据库重新打开 store，模拟进程重启后方案仍在。
  const reopened = Fastify();
  t.after(async () => { await reopened.close(); });
  registerLayoutSchemeRoutes(reopened, createLayoutSchemeStore(db));
  assert.equal((await reopened.inject('/api/layout-schemes')).json().schemes.length, 1);

  const missing = await app.inject({ method: 'DELETE', url: '/api/layout-schemes/not-found' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, 'LAYOUT_SCHEME_NOT_FOUND');
  const badId = await app.inject({ method: 'DELETE', url: '/api/layout-schemes/' + encodeURIComponent('../escape') });
  assert.equal(badId.statusCode, 400);

  const removed = await app.inject({ method: 'DELETE', url: '/api/layout-schemes/' + scheme.id });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.json(), { ok: true });
  assert.deepEqual((await app.inject('/api/layout-schemes')).json(), { schemes: [] });
});

test('布局方案数量达到上限后拒绝继续保存，删除后可再次保存', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  registerLayoutSchemeRoutes(app, createLayoutSchemeStore(db));
  const layout = defaultLayout('display');
  for (let index = 1; index <= layoutSchemeLimits.maxCount; index += 1) {
    const saved = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '方案' + index, layout } });
    assert.equal(saved.statusCode, 201);
  }
  const overflow = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '超额方案', layout } });
  assert.equal(overflow.statusCode, 409);
  assert.equal(overflow.json().code, 'LAYOUT_SCHEME_LIMIT');
  const first = (await app.inject('/api/layout-schemes')).json().schemes[0];
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/layout-schemes/' + first.id })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '新方案', layout } })).statusCode, 201);
});

test('已保存方案可通过 replace-layout 套用到当前会议 display，不影响 mobile', async (t) => {
  const db = new DatabaseSync(':memory:');
  const app = Fastify();
  t.after(async () => {
    await app.close();
    db.close();
  });
  const assetStore = createAssetStore(db, undefined);
  registerLayoutSchemeRoutes(app, createLayoutSchemeStore(db));
  registerMeetingRoutes(app, createMeetingStore(db, assetStore.exists), createMeetingArchiveService(assetStore));
  const current = (await app.inject('/api/meetings/current')).json();
  const display = structuredClone(current.layouts.display);
  display.background.color = '#654321';
  const created = await app.inject({ method: 'POST', url: '/api/layout-schemes', payload: { name: '深色背景', layout: display } });
  assert.equal(created.statusCode, 201);
  const scheme = created.json().scheme;

  const command = await app.inject({ method: 'POST', url: '/api/meetings/' + current.id + '/commands', payload: {
    requestId: 'apply-scheme-1', expectedRevision: current.revision,
    action: 'replace-layout', surface: 'display', layout: scheme.layout,
  } });
  assert.equal(command.statusCode, 200);
  assert.equal(command.json().layouts.display.background.color, '#654321');
  assert.deepEqual(command.json().layouts.mobile, current.layouts.mobile);
});
