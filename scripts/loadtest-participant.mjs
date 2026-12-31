#!/usr/bin/env node
// 手机端压测：N 个虚拟手机真实 join + 长轮询 + 5s 兜底 state；--burst 模拟「一次广播唤醒 N 人」的并发 state。
// 仅用于获授权的测试课堂。默认会加入课堂并影响在线人数，不提问或点赞。
// --ask=N 每台手机提交 N 条提问（要求会议 running，可能触发付费模型调用），
// 可选 --vote=1 给刚提交的提问点赞、--reply-wait=45 轮询学伴回复并统计回复率与延迟；
// --stats=URL --cookie=... 读取 /api/model-routing/stats（管理员会话 Cookie），核对路由 / 429 / 降级 / 排队计数。
// 用法: node scripts/loadtest-participant.mjs --origin=https://meeting.example.test --invite=XXXX --n=2 --duration=10
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';

const A = Object.fromEntries(process.argv.slice(2).map(a => {
  const i = a.indexOf('=');
  return i < 0 ? [a.replace(/^--/, ''), '1'] : [a.slice(2, i), a.slice(i + 1)];
}));
const ORIGIN = new URL(A.origin), INVITE = A.invite, N = +(A.n ?? 100), DUR = +(A.duration ?? 30) * 1000;
const LOCAL = A.local, BURST = +(A.burst ?? 0), HEALTH = A.health ?? '';
const ASK = +(A.ask ?? 0), VOTE = A.vote === '1', REPLY_WAIT = +(A['reply-wait'] ?? 0) * 1000;
const STATS_URL = A.stats ?? '', COOKIE = A.cookie ?? '';
// 云端入口需要 sharecode（?sharecode=xxx 追加到每个请求）；本地局域网入口不需要。
const SHARECODE = A.sharecode ?? '';
const IS_TLS = ORIGIN.protocol === 'https:';
const lib = IS_TLS ? https : http;
const agent = IS_TLS
  ? new https.Agent({ keepAlive: true, maxSockets: N * 4 })
  : new http.Agent({ keepAlive: true, maxSockets: N * 4 });
const withCode = (path) => SHARECODE ? path + (path.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SHARECODE) : path;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withCodeUrl = (url) => SHARECODE ? url + (url.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SHARECODE) : url;

function call(method, path, { token, body, signal, timeoutMs = 30000 } = {}) {
  return new Promise(resolve => {
    const t0 = performance.now(), data = body ? Buffer.from(JSON.stringify(body)) : null;
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    // 每次请求必须有上限，否则网关挂起会让整个压测卡死（尤其是等待响应头的请求）。
    const timer = setTimeout(() => { try { req.destroy(new Error('TIMEOUT')); } catch { /* ignore */ } }, timeoutMs);
    const headers = { host: ORIGIN.host, origin: ORIGIN.origin };
    if (data) { headers['content-type'] = 'application/json'; headers['content-length'] = data.length; }
    if (token) { headers.authorization = 'Bearer ' + token; headers['x-participant-token'] = token; }
    const req = lib.request({
      host: ORIGIN.hostname, port: ORIGIN.port || (IS_TLS ? 443 : 80), path: withCode(path), method, headers, agent, signal,
      ...(IS_TLS ? {} : { localAddress: LOCAL }),
    }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', c => { bytes += c.length; chunks.push(c); });
      res.on('end', () => {
        let json; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* non-json */ }
        done({ status: res.statusCode, ms: performance.now() - t0, bytes, json });
      });
      res.on('aborted', () => done({ status: 0, ms: performance.now() - t0, bytes, error: 'RESPONSE_ABORTED' }));
    });
    req.on('error', e => done({ status: 0, ms: performance.now() - t0, bytes: 0, error: e.code ?? e.message }));
    if (data) req.write(data);
    req.end();
  });
}

const stat = new Map();
function rec(kind, r) {
  let s = stat.get(kind);
  if (!s) stat.set(kind, s = { n: 0, err: 0, bytes: 0, status: {}, errs: {}, ms: [] });
  s.n++; s.bytes += r.bytes; s.ms.push(r.ms);
  if (r.status) s.status[r.status] = (s.status[r.status] ?? 0) + 1;
  else { s.err++; const code = r.error ?? 'ERR'; s.errs[code] = (s.errs[code] ?? 0) + 1; }
}
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };

// 1) 全部手机真实 join
const cards = [];
const joins = await Promise.all(Array.from({ length: N }, () => call('POST', '/api/participant/join', { body: { invite: INVITE } })));
for (const j of joins) {
  rec('join', j);
  if (j.status === 200 && typeof j.json?.token === 'string' && j.json.token) {
    cards.push({ token: j.json.token, since: -1 });
  }
}
if (!cards.length) {
  const join = stat.get('join');
  console.error('全部 join 失败', join?.status, join?.errs);
  process.exit(1);
}
console.log(`join ok ${cards.length}/${N}`);

// 2) 长轮询循环 + 5s 兜底 state（与 participant.js 行为一致）
const until = Date.now() + DUR, inflight = new Set();
const abortAll = setTimeout(() => { for (const ac of inflight) ac.abort(); }, DUR);

async function longPoll(c) {
  while (Date.now() < until) {
    const ac = new AbortController(); inflight.add(ac);
    const r = await call('GET', `/api/participant/realtime?since=${c.since}`, { token: c.token, signal: ac.signal, timeoutMs: 35000 });
    inflight.delete(ac);
    if (!(r.status === 0 && ac.signal.aborted)) rec('realtime', r); // 结束时的主动中断不计错误
    if (r.status === 200) {
      if (typeof r.json?.seq === 'number') c.since = r.json.seq;
    } else await sleep(1500); // 与真实手机端一致：任何失败都等待 1500ms 再续连，不立即重试
  }
}
async function fallback(c) {
  while (Date.now() < until) {
    await sleep(5000);
    if (Date.now() >= until) break;
    rec('state', await call('GET', '/api/participant/state', { token: c.token }));
  }
}
// 3) 健康探测走 5173（Vite 代理到同一 API 进程），看广播是否拖慢其他接口
let health = [];
const healthTimer = HEALTH ? setInterval(async () => {
  const t0 = performance.now();
  try {
    const res = await fetch(withCodeUrl(HEALTH + '/api/healthz'), { signal: AbortSignal.timeout(5000) });
    await res.text(); health.push({ ok: res.ok, ms: performance.now() - t0 });
  } catch { health.push({ ok: false, ms: performance.now() - t0 }); }
}, 250) : null;

// 4) 提问 / 点赞 / 学伴回复统计（要求会议处于 running，--ask>0 时启用）
const asked = []; // { id, sentAt }
async function askPhase() {
  if (ASK <= 0) return;
  await sleep(Math.min(3000, DUR / 4));
  const t0 = performance.now();
  console.log(`提问阶段：${cards.length} 台 × ${ASK} 条同时提交…`);
  await Promise.all(cards.map(async (c, ci) => {
    for (let k = 1; k <= ASK; k += 1) {
      const body = { clientMessageId: randomUUID(), text: `压测提问${ci + 1}-${k}：这个知识点该怎么理解？` };
      const r = await call('POST', '/api/participant/questions', { token: c.token, body });
      rec('ask', r);
      if (r.status === 200 && r.json?.id) {
        asked.push({ id: r.json.id, sentAt: Date.now() });
        if (VOTE) {
          const v = await call('POST', `/api/participant/questions/${r.json.id}/vote`, { token: c.token, body: { voted: true } });
          rec('vote', v);
        }
      }
    }
  }));
  const ok = stat.get('ask')?.status?.[200] ?? 0;
  console.log(`提问提交完成：${ok}/${cards.length * ASK} 成功，墙钟 ${(performance.now() - t0).toFixed(0)}ms`);
  if (!asked.length || REPLY_WAIT <= 0) return;

  // 轮询每台手机的 state，统计「提问 → 学伴回复落库」的覆盖率与延迟（只算本次提交的提问）。
  const pending = new Set(asked.map(item => item.id));
  const sentAt = new Map(asked.map(item => [item.id, item.sentAt]));
  const repliedMs = [];
  const deadline = Date.now() + REPLY_WAIT;
  // 只从少量手机采样 state（live.items 为全场共享），避免回复轮询本身把网关打满。
  const samplers = cards.slice(0, Math.min(8, cards.length));
  while (pending.size && Date.now() < deadline) {
    await sleep(2000);
    const results = await Promise.all(samplers.map(async c => {
      const r = await call('GET', '/api/participant/state', { token: c.token });
      rec('reply-state', r);
      return r;
    }));
    for (const r of results) {
      if (r.status !== 200) continue;
      const items = r.json?.live?.items ?? [];
      for (const it of items) {
        if (!pending.has(it.id) || !it.botReply) continue;
        repliedMs.push(Date.now() - (sentAt.get(it.id) ?? Date.now()));
        pending.delete(it.id);
      }
    }
  }
  console.log(`学伴回复：${asked.length - pending.size}/${asked.length} 在 ${Math.round(REPLY_WAIT / 1000)}s 内落库，未回 ${pending.size} 条；`
    + (repliedMs.length ? `延迟 p50 ${pct(repliedMs, .5).toFixed(0)}ms / p95 ${pct(repliedMs, .95).toFixed(0)}ms / max ${Math.max(...repliedMs)}ms` : '无回复'));
}

const work = cards.map(c => Promise.all([longPoll(c), fallback(c)]));
// 5) 广播惊群模拟：全部手机同时 GET state（= 一次互动变化唤醒所有长轮询后的服务端计算量）
if (BURST > 0) {
  await sleep(Math.floor(DUR / 2));
  for (let round = 1; round <= BURST; round++) {
    const t0 = performance.now();
    const res = await Promise.all(cards.map(c => call('GET', '/api/participant/state', { token: c.token })));
    const wall = performance.now() - t0;
    for (const r of res) rec('burst-state', r);
    console.log(`burst#${round}: ${cards.length} 并发 state 墙钟 ${wall.toFixed(0)}ms，最大单请求 ${Math.max(...res.map(r => r.ms)).toFixed(0)}ms，均字节 ${Math.round(res.reduce((a, r) => a + r.bytes, 0) / res.length)}`);
    if (round < BURST) await sleep(2500);
  }
}
await Promise.race([
  Promise.all([askPhase(), ...work]),
  sleep(DUR + REPLY_WAIT + 20000), // 兜底：任何请求异常挂起也必须在有限时间内出报告
]);
clearTimeout(abortAll);
if (healthTimer) clearInterval(healthTimer);

// 6) 模型路由观测（管理员会话读取）
if (STATS_URL) {
  try {
    const url = new URL(STATS_URL);
    const lib = url.protocol === 'https:' ? https : http;
    const body = await new Promise((resolve, reject) => {
      const req = lib.request(url, { method: 'GET', headers: { ...(COOKIE ? { cookie: COOKIE } : {}) } }, res => {
        let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
      });
      req.on('error', reject); req.end();
    });
    if (body.status === 200) {
      const s = JSON.parse(body.body);
      console.log('--- 模型路由统计 ---');
      for (const [id, c] of Object.entries(s.channels)) {
        console.log(`通道 ${id}(${c.label}): configured=${c.configured} active=${c.active} queued=${c.queued} circuitOpen=${c.circuitOpen} 熔断次数=${c.circuitOpenedCount}`);
      }
      for (const [scene, v] of Object.entries(s.scenes)) {
        for (const [cid, m] of Object.entries(v.metrics)) {
          if (!m.attempts && !m.unavailable && !m.circuitSkips) continue;
          console.log(`  ${scene} → ${cid}(${v.model}): attempts=${m.attempts} ok=${m.succeeded} fail=${m.failed} 429=${m.rateLimited} 超时=${m.timeouts} 繁忙=${m.busy} 重试=${m.retries} 降级=${m.fallbacks} 熔断跳过=${m.circuitSkips} p50=${m.p50Ms}ms p95=${m.p95Ms}ms`);
        }
      }
    } else console.log(`读取模型路由统计失败：HTTP ${body.status}`);
  } catch (error) { console.log('读取模型路由统计失败：' + (error instanceof Error ? error.message : error)); }
}

// 7) 报告
const rows = [];
for (const [kind, s] of stat) {
  rows.push({ kind, n: s.n, err: s.err, avgB: Math.round(s.bytes / Math.max(1, s.n)), p50: Math.round(pct(s.ms, .5)), p95: Math.round(pct(s.ms, .95)), p99: Math.round(pct(s.ms, .99)), status: JSON.stringify(s.status), errors: JSON.stringify(s.errs) });
}
console.table(rows);
console.log(`总请求 ${rows.reduce((a, r) => a + r.n, 0)}，时长 ${(DUR / 1000).toFixed(0)}s，平均 ${(rows.reduce((a, r) => a + r.n, 0) / (DUR / 1000)).toFixed(1)} req/s`);
if (health.length) {
  console.log(`healthz 探测 ${health.length} 次：失败 ${health.filter(h => !h.ok).length}，p50 ${pct(health.map(h => h.ms), .5).toFixed(0)}ms，p95 ${pct(health.map(h => h.ms), .95).toFixed(0)}ms，max ${Math.max(...health.map(h => h.ms)).toFixed(0)}ms`);
}
agent.destroy();
process.exit(0);
