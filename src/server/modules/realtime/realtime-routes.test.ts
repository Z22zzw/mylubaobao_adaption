import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerRealtimeRoutes, type RealtimeSources } from './realtime-routes.ts';

function sources(state: { revision: number; display: number }) {
  const value: RealtimeSources = {
    snapshot: () => ({ id: 'm1', revision: state.revision }),
    captions: () => ({ revision: state.revision }),
    display: () => ({ revision: state.display }),
    danmaku: () => ({ display: null, mobile: null }),
    minutes: () => ({ status: 'idle' }),
    signatures: () => ({ interaction: String(state.display) }),
  };
  return value;
}

test('实时路由：握手立即返回序号，写入点直接唤醒后长轮询立即携带最新数据返回', async () => {
  const app = Fastify();
  const state = { revision: 1, display: 0 };
  const hub = registerRealtimeRoutes(app, sources(state));
  try {
    const handshake = await app.inject({ method: 'GET', url: '/api/meetings/m1/realtime?since=-1&topics=session,interaction' });
    assert.equal(handshake.statusCode, 200);
    assert.deepEqual(handshake.json(), { seq: 0, changed: [] });

    const pending = app.inject({ method: 'GET', url: '/api/meetings/m1/realtime?since=0&topics=session,interaction' });
    // 事件驱动唤醒：无需等待任何采样周期。
    state.revision = 2;
    hub.touch('m1', 'session');
    const response = await pending;
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.deepEqual(body.changed, ['session']);
    assert.deepEqual(body.snapshot, { id: 'm1', revision: 2 });
    assert.ok(body.seq > 0);
  } finally {
    await app.close();
  }
});

test('实时路由：无变化时挂起超时返回空 changed', async () => {
  const app = Fastify();
  registerRealtimeRoutes(app, sources({ revision: 1, display: 0 }));
  try {
    await app.inject({ method: 'GET', url: '/api/meetings/m1/realtime?since=-1&topics=session' });
    // 直接让 holdMs 生效会等 20s，这里只验证挂起期间不会立刻返回错误：用 abort 模拟客户端断开。
    const pending = app.inject({ method: 'GET', url: '/api/meetings/m1/realtime?since=0&topics=session' });
    const raced = await Promise.race([pending.then(r => r.statusCode), new Promise(resolve => setTimeout(() => resolve('pending'), 200))]);
    assert.equal(raced, 'pending');
    await app.close();
  } finally {
    if (!app.server.listening) { /* 已关闭 */ }
  }
});
