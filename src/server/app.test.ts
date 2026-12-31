import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { test, type TestContext } from 'node:test';
import type { AssignmentOptions, AssignmentPage, AssignmentRecord } from '../contracts/assignments.ts';
import type { ChatConversationDetail } from '../contracts/chat.ts';
import type { MeetingMinutes, MeetingMinutesVersion, MinutesDiagnostics } from '../contracts/meeting-minutes.ts';
import type { MeetingSnapshot } from '../contracts/meeting.ts';
import type { InteractionEntry } from '../contracts/interaction.ts';
import { qianwenBaseUrl, qianwenCredentialRef, qianwenDefaultModelId } from '../contracts/model-configuration.ts';
import { latestMeetingArchiveSkillId, meetingOverviewSkillId, type SkillRun } from '../contracts/skills.ts';
import { createApp } from './app.ts';
import { createChatStore } from './modules/agent/chat-store.ts';
import { createLocalAdminAuth } from './modules/auth/local-admin-auth.ts';
import { createQianwenCredential } from './modules/settings/qianwen-credential.ts';

const path = '/api/settings/preferences';
const initialPreferences = {
  theme: 'light',
  inspectorWidth: 316,
  sidebarWidth: 196,
  sidebarCollapsed: false,
};
const authProbePath = '/api/settings/preferences';

/** 设置页已下线：模型配置的 HTTP 路由不再存在，测试直接写入保留的内部存储与凭据文件。 */
function seedProvider(databasePath: string, id: string, configuration: Record<string, unknown>, revision = 1) {
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare('INSERT INTO model_providers (id, revision, configuration_json) VALUES (?, ?, ?)')
      .run(id, revision, JSON.stringify(configuration));
  } finally {
    db.close();
  }
}

function providerRows(databasePath: string) {
  const db = new DatabaseSync(databasePath);
  try {
    return db.prepare('SELECT id, revision, configuration_json FROM model_providers ORDER BY rowid')
      .all() as Array<{ id: string; revision: number; configuration_json: string }>;
  } finally {
    db.close();
  }
}

function seedQianwenCredential(databasePath: string, apiKey: string) {
  createQianwenCredential(databasePath).save({ apiKey });
}

test('caption settings select the engine and keep the key outside the database and response', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-caption-settings-'));
  const databasePath = join(directory, 'app.sqlite');
  const key = 'sk-test.OFFLINE.synthetic-test-credential';
  const settings = '/api/settings/captions';
  const secretPath = join(directory, 'secrets', 'qwen-chat.key');
  let openCount = 0;
  const qwenCaptionOpen = async (options: { apiKey: string }) => {
    assert.deepEqual(options, { apiKey: key });
    openCount++;
    return { async write() {}, async finish() {}, close() {} };
  };
  let app = createApp({ databasePath, qwenCaptionOpen });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  assert.deepEqual((await app.inject(settings)).json(), {
    source: 'native', active: false, qwenCredential: 'missing',
  });
  const save = () => app.inject({ method: 'PUT', url: settings, payload: { source: 'qwen' } });
  assert.equal((await save()).statusCode, 200);
  const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const root = '/api/meetings/' + meeting.id;
  assert.equal((await app.inject({ method: 'POST', url: root + '/commands', payload: {
    requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start',
  } })).statusCode, 200);
  const ownerId = randomUUID();
  const start = () => app.inject({ method: 'POST', url: root + '/captions/start', payload: { ownerId } });
  const missing = await start();
  assert.equal(missing.json().code, 'CAPTION_QWEN_CREDENTIAL');
  assert.equal(openCount, 0);
  const legacyWrite = await app.inject({ method: 'PUT', url: settings + '/credential', payload: { apiKey: key } });
  assert.equal(legacyWrite.statusCode, 404, legacyWrite.body);
  assert.equal((await app.inject(settings)).json().qwenCredential, 'missing');
  assert.deepEqual(createQianwenCredential(databasePath).save({ apiKey: key }), { saved: true });
  const configured = await app.inject(settings);
  assert.deepEqual(configured.json(), { source: 'qwen', active: false, qwenCredential: 'configured' });
  assert.equal(configured.body.includes(key), false);
  assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
  const active = await start();
  assert.equal(active.statusCode, 200, active.body);
  assert.equal(openCount, 1);
  assert.equal((await app.inject(settings)).json().active, true);
  assert.equal((await save()).statusCode, 409);
  await app.close();
  assert.equal((await readFile(databasePath)).includes(key), false);
  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.prepare('UPDATE caption_preferences SET corrections = ? WHERE id = 1')
      .run(JSON.stringify([{ from: '鲁班论谈', to: '鲁班论坛' }]));
  } finally {
    legacy.close();
  }
  app = createApp({ databasePath });
  const restored = await app.inject(settings);
  assert.deepEqual(restored.json(), { source: 'qwen', active: false, qwenCredential: 'configured' });
  assert.equal(restored.body.includes(key), false);
  await rename(secretPath, secretPath + '.saved');
  await mkdir(secretPath);
  const local = await app.inject({ method: 'PUT', url: settings, payload: { source: 'native' } });
  assert.equal(local.statusCode, 200, local.body);
  assert.equal(local.json().source, 'native');
  assert.equal(local.json().qwenCredential, 'unavailable');
});

test('migrates the legacy Qianwen caption key once and uses the shared key for captions and chat', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-qianwen-key-migration-'));
  const databasePath = join(directory, 'app.sqlite');
  const secrets = join(directory, 'secrets');
  const legacyPath = join(secrets, 'qwen-caption.key');
  const credentialPath = join(secrets, 'qwen-chat.key');
  const key = 'sk-ws-SYNTHETIC.legacy-caption-key';
  await mkdir(secrets, { mode: 0o700 });
  await writeFile(legacyPath, key, { mode: 0o600 });

  const openedCaptions: string[] = [];
  const openedChat: Array<string | undefined> = [];
  const create = () => createApp({
    databasePath,
    async qwenCaptionOpen({ apiKey }) {
      openedCaptions.push(apiKey);
      return { async write() {}, async finish() {}, close() {} };
    },
    async *qianwenChatStream(_provider, _messages, _signal, { credential }) {
      openedChat.push(credential);
      yield '测试回复';
    },
  });
  let app = create();
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  const captionSettings = '/api/settings/captions';
  const captionState = await app.inject(captionSettings);
  assert.deepEqual(captionState.json(), { source: 'native', active: false, qwenCredential: 'configured' });
  assert.equal(captionState.body.includes(key), false);
  assert.equal((await stat(credentialPath)).mode & 0o777, 0o600);
  assert.equal((await readFile(credentialPath, 'utf8')).trim(), key);
  const providerId = randomUUID();
  seedProvider(databasePath, providerId, {
    name: '千问', protocol: 'openai-compatible', capabilities: ['chat'], baseUrl: qianwenBaseUrl,
    modelId: qianwenDefaultModelId, credentialRef: qianwenCredentialRef,
  });
  assert.equal((await readFile(databasePath)).includes(key), false);

  const qwen = await app.inject({ method: 'PUT', url: captionSettings, payload: { source: 'qwen' } });
  assert.equal(qwen.statusCode, 200, qwen.body);
  const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meetingPath = `/api/meetings/${meeting.id}`;
  const started = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
    requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start',
  } });
  assert.equal(started.statusCode, 200, started.body);
  const captions = await app.inject({ method: 'POST', url: meetingPath + '/captions/start', payload: { ownerId: randomUUID() } });
  assert.equal(captions.statusCode, 200, captions.body);
  assert.deepEqual(openedCaptions, [key]);

  await app.close();
  assert.equal((await readFile(databasePath)).includes(key), false);
  await writeFile(legacyPath, 'sk-ws-SYNTHETIC.later-legacy-key', { mode: 0o600 });
  app = create();
  const conversation = `/api/conversations/${randomUUID()}`;
  assert.equal((await app.inject({ method: 'PUT', url: conversation })).statusCode, 200);
  const chat = await app.inject({ method: 'POST', url: conversation + '/messages', payload: {
    requestId: randomUUID(), providerId, providerRevision: 1, prompt: '测试问题', attachments: [],
  } });
  assert.equal(chat.statusCode, 200, chat.body);
  assert.match(chat.body, /测试回复/);
  assert.equal(chat.body.includes(key), false);
  assert.deepEqual(openedChat, [key]);
});

test('Token Plan key uses realtime captions and falls back to chunked when realtime fails', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-streaming-caption-'));
  const databasePath = join(directory, 'app.sqlite');
  const tokenKey = 'sk-sp-OFFLINE.token-plan-key';
  const streamingKey = 'sk-ws-OFFLINE.streaming-asr-key';
  const realtime: string[] = [];
  const streamed: string[] = [];
  const chunked: string[] = [];
  const session = () => ({ async write() {}, async finish() {}, close() {} });
  const create = (failRealtime = false) => createApp({
    databasePath, qianwenApiKey: tokenKey, streamingCaptionApiKey: streamingKey,
    async realtimeCaptionOpen({ apiKey }) {
      realtime.push(apiKey);
      if (failRealtime) throw new Error('realtime unavailable');
      return session();
    },
    async qwenCaptionOpen({ apiKey }) { streamed.push(apiKey); return session(); },
    async chunkedCaptionOpen({ apiKey }) { chunked.push(apiKey); return session(); },
  });

  let app = create();
  t.after(async () => {
    try { await app.close(); } catch { /* already closed */ }
    await rm(directory, { recursive: true, force: true });
  });
  const settings = '/api/settings/captions';
  assert.equal((await app.inject({ method: 'PUT', url: settings, payload: { source: 'qwen' } })).statusCode, 200);
  const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const meetingPath = `/api/meetings/${meeting.id}`;
  const started = await app.inject({ method: 'POST', url: meetingPath + '/commands', payload: {
    requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start',
  } });
  assert.equal(started.statusCode, 200, started.body);
  const captions = await app.inject({ method: 'POST', url: meetingPath + '/captions/start', payload: { ownerId: randomUUID() } });
  assert.equal(captions.statusCode, 200, captions.body);
  assert.deepEqual(realtime, [tokenKey], 'sk-sp- Key 优先走 realtime 实时转写');
  assert.deepEqual(streamed, [], '走 realtime 时不再走按量流式 ASR');
  assert.deepEqual(chunked, [], '实时链路成功时不分块');
  await app.inject({ method: 'POST', url: meetingPath + '/captions/stop', payload: { ownerId: 'x' } }).catch(() => undefined);
  await app.close();

  // 关闭字幕会话后重启应用测试回退：realtime 打不开时自动降级为同一 Key 的分块 HTTP。
  app = create(true);
  assert.equal((await app.inject({ method: 'PUT', url: settings, payload: { source: 'qwen' } })).statusCode, 200);
  const fallbackCaptions = await app.inject({ method: 'POST', url: meetingPath + '/captions/start', payload: { ownerId: randomUUID() } });
  assert.ok([200, 409].includes(fallbackCaptions.statusCode), fallbackCaptions.body);
  if (fallbackCaptions.statusCode === 200) {
    assert.deepEqual(realtime, [tokenKey, tokenKey]);
    assert.deepEqual(chunked, [tokenKey], 'realtime 失败后自动回退到同一 Key 的 2.5 秒分块 ASR');
  }
});
test('Qianwen text chat keeps credentials and earlier local messages out of the API response and cloud context', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-qianwen-chat-'));
  const databasePath = join(directory, 'app.sqlite');
  const key = 'sk-ws-SYNTHETIC.qianwen-chat-key';
  const conversationId = randomUUID();
  const providerId = randomUUID();
  const conversation = '/api/conversations/' + conversationId;
  const requests: unknown[] = [];
  const create = () => createApp({ databasePath, async *qianwenChatStream(_provider, messages, _signal, options) {
    assert.equal(options.credential, key);
    requests.push(messages);
    yield '测试通过';
  } });
  let app = create();
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  seedQianwenCredential(databasePath, key);
  assert.equal((await stat(join(directory, 'secrets', 'qwen-chat.key'))).mode & 0o777, 0o600);
  const cloudCredential = createQianwenCredential(databasePath);
  assert.equal(cloudCredential.status(), 'configured');
  seedProvider(databasePath, providerId, { name: '千问 Flash', protocol: 'openai-compatible', capabilities: ['chat'],
    baseUrl: qianwenBaseUrl, modelId: 'qwen3.8-flash', credentialRef: qianwenCredentialRef }, 1);
  const providerRevision = 1;
  const db = new DatabaseSync(databasePath);
  try {
    const chats = createChatStore(db);
    chats.ensureConversation(conversationId);
    const requestId = randomUUID();
    chats.startTurn({ conversationId, requestId, fingerprint: 'old-local-turn', providerId,
      providerRevision: 1, modelId: 'local', prompt: '本地旧问题', attachments: [] });
    chats.finishTurn(requestId, 'completed', '本地旧回复', null);
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM model_providers').all()).includes(key), false);
  } finally {
    db.close();
  }
  await app.close();
  app = create();
  assert.deepEqual(providerRows(databasePath).map(row => row.id), [providerId]);
  const withAttachment = await app.inject({ method: 'POST', url: conversation + '/messages', payload: {
    requestId: randomUUID(), providerId, providerRevision, prompt: '附件测试',
    attachments: [{ name: 'sample.txt', mime: 'text/plain', data: Buffer.from('合成附件').toString('base64') }],
  } });
  assert.equal(withAttachment.json().code, 'CHAT_QIANWEN_TEXT_ONLY');
  for (const prompt of ['第一条合成消息', '第二条合成消息']) {
    const result = await app.inject({ method: 'POST', url: conversation + '/messages', payload: {
      requestId: randomUUID(), providerId, providerRevision, prompt, attachments: [],
    } });
    assert.equal(result.statusCode, 200, result.body);
    assert.match(result.body, /测试通过/);
  }
  assert.deepEqual(requests, [
    [{ role: 'user', content: '第一条合成消息' }],
    [{ role: 'user', content: '第一条合成消息' }, { role: 'assistant', content: '测试通过' },
      { role: 'user', content: '第二条合成消息' }],
  ]);
  const history = (await app.inject(conversation)).json<ChatConversationDetail>();
  assert.deepEqual(history.turns.map(turn => turn.status), ['completed', 'completed', 'completed']);
  assert.equal(history.turns[0].output, '本地旧回复');
});

test('Qianwen minutes keep a live draft and deterministically finalize phases while running, then finalize with a light head when the host ends the meeting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-minutes-integration-'));
  const databasePath = join(directory, 'app.sqlite');
  const key = 'sk-test.SYNTHETIC.minutes-integration';
  // 第一条字幕足够长（约 1400 字），达到同主题安全上限（phaseHardChars=1200）后直接成为阶段 1；尾巴在结束时定稿为阶段 2。
  const first = '周四检查样衣时请重点看领口和袖口的针脚是否平整，走线是否顺直，纽扣和拉链是否牢固。'.repeat(35);
  const tail = '周五提交反馈时请把每个人负责的尺码、数量和修改意见一并写清楚，不要遗漏，并在群里回复确认收到，方便统一整理。';
  const requests: Array<{ kind: 'live' | 'head'; input: Record<string, unknown> }> = [];
  const app = createApp({
    databasePath,
    async qwenCaptionOpen(_options, publish) {
      return {
        async write() {
          publish({ final: false, text: '临时结果', startMs: 0, endMs: 20 });
          publish({ final: true, text: first, startMs: 0, endMs: 50 });
        },
        async finish() { publish({ final: true, text: tail, startMs: 50, endMs: 100 }); },
        close() {},
      };
    },
    async *qianwenChatStream(_provider, messages, _signal, options) {
      assert.equal(options.credential, key);
      assert.equal(options.requireComplete, true);
      const system = String(messages[0].content);
      const content = JSON.parse(String(messages[1].content)) as Record<string, unknown>;
      if (system.includes('实时纪要助手')) {
        requests.push({ kind: 'live', input: content });
        assert.equal(content.contract, 'minutes.live.v3');
        const window = content.window as { captions: Array<{ text: string; at: string }> };
        const captions = window.captions;
        assert.ok(Array.isArray(captions) && captions.length > 0);
        const firstPhase = requests.filter(item => item.kind === 'live').length === 1;
        const lines = firstPhase ? [
          { title: '样衣检查与反馈安排' },
          { conclusion: '周四检查样衣看领口袖口针脚，周五提交尺码数量反馈。' },
          { point: '检查领口袖口针脚' },
          { point: '周五提交尺码数量' },
          { quote: { text: captions[0]!.text.slice(0, 6) } },
          { done: true },
        ] : [
          { title: '周五反馈提交安排' },
          { conclusion: '周五提交尺码、数量与修改意见，并在群里回复确认。' },
          { point: '周五提交反馈并回复确认' },
          { quote: { text: '周五提交反馈时请把每个人负责的尺码、数量和修改意见一并写清楚' } },
          { done: true },
        ];
        for (const line of lines) yield JSON.stringify(line) + '\n';
        return;
      }
      requests.push({ kind: 'head', input: content });
      for (const line of [
        { title: '样衣检查看针脚，反馈周五交清' },
        { standfirst: '周四检查样衣要盯住领口袖口针脚，周五把尺码数量写清提交。' },
        { point: '检查与反馈分两天完成，节点清晰' },
        { action: '周五提交尺码数量反馈', quote: '周五提交反馈时请把每个人负责的尺码、数量和修改意见一并写清楚' },
        { done: true },
      ]) yield JSON.stringify(line) + '\n';
    },
  });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const root = '/api/meetings/' + meeting.id;
  const providerId = randomUUID();
  seedProvider(databasePath, providerId, { name: '千问', protocol: 'openai-compatible',
    baseUrl: qianwenBaseUrl, modelId: qianwenDefaultModelId, credentialRef: qianwenCredentialRef, capabilities: ['chat'] });
  const enable = () => app.inject({ method: 'PATCH', url: root + '/minutes', payload: { providerId } });
  const read = async () => (await app.inject(root + '/minutes')).json<MeetingMinutes>();
  assert.match((await enable()).json().message, /API Key/);
  assert.equal((await read()).enabled, false);
  seedQianwenCredential(databasePath, key);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/captions', payload: { source: 'qwen' } })).statusCode, 200);
  assert.equal((await enable()).json().enabled, true);
  const command = (action: 'start' | 'end', expectedRevision: number) => app.inject({
    method: 'POST', url: root + '/commands', payload: { action, expectedRevision, requestId: randomUUID() },
  });
  const running = (await command('start', meeting.revision)).json<MeetingSnapshot>();
  const ownerId = randomUUID();
  const started = await app.inject({ method: 'POST', url: root + '/captions/start', payload: { ownerId } });
  const frame = await app.inject({ method: 'PUT', url: root + '/captions/frames/0', headers: {
    'content-type': 'application/octet-stream', 'x-caption-owner': ownerId, 'x-caption-session': started.json().sessionId,
    'x-caption-started-at': String(Date.now()),
  }, payload: Buffer.alloc(3200) });
  assert.equal(frame.statusCode, 200, frame.body);
  // 课中：第一条长定稿达到确定性定稿阈值，直接生成阶段 1（不经过模型 hold/emit 决策）。
  await t.waitFor(async () => assert.equal((await read()).version?.phases?.length, 1), { timeout: 15_000, interval: 80 });
  const live = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  assert.equal(live.dynamicContent.minutes?.minutesView?.phases?.length, 1);
  assert.equal(live.dynamicContent.minutes?.minutesView?.draft?.title, '样衣检查与反馈安排', '归档瞬间保留上一版实时总结，讲台不闪空');
  // 课中眉题渐进刷新：阶段 1 落库后立即基于已定稿阶段流式生成标题/导语/要点，并随实时视图下发。
  await t.waitFor(async () => {
    assert.equal(requests.filter(item => item.kind === 'head').length, 1);
    const snapshot = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
    assert.equal(snapshot.dynamicContent.minutes?.minutesView?.narrative?.title, '样衣检查看针脚，反馈周五交清');
    assert.equal(snapshot.dynamicContent.minutes?.minutesView?.narrative?.standfirst,
      '周四检查样衣要盯住领口袖口针脚，周五把尺码数量写清提交。');
  }, { timeout: 15_000, interval: 80 });
  assert.deepEqual(requests.map(item => item.kind), ['live', 'head']);
  assert.equal(requests[0]!.input.contract, 'minutes.live.v3');
  assert.equal(live.dynamicContent.minutes?.minutesView?.pending, undefined, '没有请求在途时不再标记整理中');
  assert.match((await read()).version!.text, /^【样衣检查与反馈安排】/);
  const diagnostics = (await app.inject(root + '/minutes/diagnostics')).json<MinutesDiagnostics>();
  assert.equal(diagnostics.contractVersion, 'minutes.live.v3');
  assert.equal(diagnostics.phaseCount, 1);
  assert.ok(diagnostics.captionChars > 480);
  assert.ok(diagnostics.lastCheckAt !== null);
  assert.equal(diagnostics.lastAction, 'emit');

  assert.equal((await command('end', running.revision)).statusCode, 200);
  await t.waitFor(async () => {
    const state = await read();
    assert.equal(state.status, 'final');
    assert.equal(state.version?.summary?.title, '样衣检查看针脚，反馈周五交清');
  }, { timeout: 15_000, interval: 80 });
  const archived = (await app.inject(root + '/materials')).json();
  // 课中阶段 + 眉题（各 1 次）+ 结束时确定性定稿尾段（1 次）+ 最终导语收口（1 次）。
  assert.deepEqual(requests.map(item => item.kind), ['live', 'head', 'live', 'head']);
  const headInput = requests[3]!.input as { phases: Array<{ title: string }>; closing: { tail: Array<{ text: string }>; candidates: unknown[] } };
  assert.equal(headInput.phases.length, 2);
  assert.ok(headInput.closing.tail.some(item => item.text.includes('周五提交反馈')));
  assert.equal(Object.hasOwn(headInput, 'transcript'), false);
  assert.equal(Object.hasOwn(headInput, 'evidence'), false);
  const final = archived.minutes.version;
  assert.equal(final.kind, 'final');
  assert.equal(final.phases.length, 2);
  assert.equal(final.phases[1].endMs, archived.transcript.segments[1].endMs);
  assert.equal(final.summary.title, '样衣检查看针脚，反馈周五交清');
  assert.deepEqual(final.summary.phases.map((item: { sequence: number }) => item.sequence), [1, 2]);
  assert.deepEqual(final.summary.keyPoints, ['检查与反馈分两天完成，节点清晰']);
  assert.deepEqual(final.summary.actions, ['周五提交尺码数量反馈']);
  assert.equal(final.coverage.lastSegmentId, archived.transcript.segments[1].id);
  assert.match(final.text, /【样衣检查与反馈安排】/);
  assert.equal(final.evidence, undefined);
});

test('legacy local minutes cannot be sent to Qianwen by ending, retrying, or restarting an old meeting', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-model-retirement-'));
  const databasePath = join(directory, 'app.sqlite');
  let app = createApp({ databasePath });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const root = '/api/meetings/' + meeting.id;
  const url = root + '/minutes';
  const get = async () => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    return response.json<MeetingMinutes>();
  };
  assert.equal((await get()).status, 'idle');
  const providerId = randomUUID();
  const conversationId = randomUUID();
  const segmentId = randomUUID();
  const requestId = randomUUID();
  const version: MeetingMinutesVersion = {
    kind: 'incremental', text: '之前生成的纪要', revision: 1, updatedAt: Date.now(), transcriptIncomplete: false,
    coverage: { segmentCount: 1, firstSegmentId: segmentId, lastSegmentId: segmentId, startMs: 0, endMs: 20 },
  };
  const command = (action: 'start' | 'end', expectedRevision: number) => app.inject({
    method: 'POST', url: root + '/commands', payload: { requestId: randomUUID(), expectedRevision, action },
  });
  const activate = await app.inject({ method: 'PATCH', url, payload: { providerId } });
  assert.equal(activate.statusCode, 400, activate.body);
  assert.equal(activate.json().code, 'MINUTES_PROVIDER_INVALID');
  const start = await command('start', meeting.revision);
  assert.equal(start.statusCode, 200, start.body);
  const running = start.json<MeetingSnapshot>();

  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("INSERT INTO meeting_caption_transcripts VALUES (?, 'stopped', 0)").run(meeting.id);
    const writeCaption = db.prepare('INSERT INTO meeting_caption_segments (id, meeting_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)');
    writeCaption.run(segmentId, meeting.id, 0, 20, '已归入纪要的字幕');
    writeCaption.run(randomUUID(), meeting.id, 21, 40, '上一版纪要后的字幕');
    db.prepare("INSERT INTO meeting_minutes (meeting_id, provider_id, status, version_json, error, final_requested) VALUES (?, ?, 'ready', ?, NULL, 0)").run(meeting.id, providerId, JSON.stringify(version));
    const chats = createChatStore(db);
    chats.ensureConversation(conversationId);
    chats.startTurn({ conversationId, requestId, fingerprint: 'legacy', providerId, providerRevision: 1,
      modelId: 'local-fixture', prompt: '以前的问题', attachments: [] });
    chats.finishTurn(requestId, 'completed', '以前的回复', null);
  } finally {
    db.close();
  }
  const end = await command('end', running.revision);
  assert.equal(end.statusCode, 200, end.body);
  assert.deepEqual((await get()).version, version);
  assert.notEqual((await get()).status, 'finalizing');
  const retry = await app.inject({ method: 'POST', url: url + '/retry' });
  assert.equal(retry.statusCode, 409, retry.body);
  assert.equal(retry.json().code, 'MINUTES_DISABLED');
  await app.close();
  // Reopen a database with the original schema and an existing local minutes row.
  const original = new DatabaseSync(databasePath);
  original.exec('ALTER TABLE meeting_minutes DROP COLUMN qianwen_provider_id');
  original.close();
  app = createApp({ databasePath });
  assert.equal((await get()).enabled, false);
  assert.deepEqual((await get()).version, version);
  const archived = await app.inject(root + '/materials');
  assert.equal(archived.statusCode, 200, archived.body);
  assert.deepEqual(archived.json().minutes.version, version);
  const history = (await app.inject('/api/conversations/' + conversationId)).json<ChatConversationDetail>();
  assert.equal(history.turns[0]?.output, '以前的回复');
  assert.equal(history.turns[0]?.status, 'completed');
});

test('local assignments connect real students and meetings and survive a restart and archive removal', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-assignments-'));
  const databasePath = join(directory, 'app.sqlite');
  let app = createApp({ databasePath });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const assignments = '/api/assignments';
  async function options() {
    const response = await app.inject(assignments + '/options');
    assert.equal(response.statusCode, 200, response.body);
    return response.json<AssignmentOptions>();
  }

  assert.equal((await options()).meetings.total, 0);
  for (const className of ['一班', '二班']) {
    const response = await app.inject({ method: 'POST', url: '/api/students', payload: {
      requestId: randomUUID(), values: { 姓名: '测试同名', 班级: className },
    } });
    assert.equal(response.statusCode, 201, response.body);
  }
  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const commands = '/api/meetings/' + meeting.id + '/commands';
  const command = async (action: object) => {
    const response = await app.inject({ method: 'POST', url: commands, payload: {
      ...action, requestId: randomUUID(), expectedRevision: meeting.revision,
    } });
    assert.equal(response.statusCode, 200, response.body);
    meeting = response.json<MeetingSnapshot>();
  };
  const { students, meetings } = await options();
  assert.equal(meetings.total, 0);
  assert.equal(students.total, 2);
  const student = students.items.find(item => item.className === '二班');
  assert.ok(student);
  assert.equal(student.name, '测试同名');
  const payload = {
    studentId: student.id, meetingId: meeting.id, title: '  课堂反馈  ',
    body: '  第一行\n\n' + '第二行'.repeat(600) + '  ',
    submittedAt: Date.parse('2026-11-10T08:23:45.678+08:00'),
  };
  const requestId = randomUUID();
  const create = (changes: object = {}) => app.inject({ method: 'POST', url: assignments, payload: {
    ...payload, requestId, ...changes,
  } });
  assert.equal((await create()).json().code, 'INVALID_MEETING');
  await command({ action: 'update-metadata', topic: '本机测试会议', speaker: '测试讲师' });
  await command({ action: 'start' });
  await command({ action: 'pause' });
  assert.equal((await options()).meetings.items[0]?.phase, 'paused');
  const created = await create();
  assert.equal(created.statusCode, 201, created.body);
  const record = created.json<AssignmentRecord>();
  assert.equal(record.title, '课堂反馈');
  assert.equal(record.body, payload.body);
  assert.equal(record.submittedAt, payload.submittedAt);
  assert.equal(record.studentClass, '二班');
  assert.equal(record.meetingTitle, '本机测试会议');
  assert.equal((await create()).json().id, record.id);
  assert.equal((await create({ title: '另一次提交' })).json().code, 'REQUEST_ID_REUSED');
  const list = (await app.inject(assignments)).json<AssignmentPage>();
  assert.equal(list.total, 1);
  assert.equal(Object.hasOwn(list.records[0], 'body'), false);
  const recordUrl = assignments + '/' + record.id;
  const patch = (expectedRevision: number, changes: object = {}) => app.inject({
    method: 'PATCH', url: recordUrl, payload: { ...payload, expectedRevision, ...changes },
  });
  const edited = await patch(record.revision, { body: '更正的正文' });
  assert.equal(edited.statusCode, 200, edited.body);
  const updated = edited.json<AssignmentRecord>();
  assert.equal((await patch(record.revision)).json().code, 'ASSIGNMENT_CONFLICT');
  assert.equal((await app.inject({ url: recordUrl, headers: { Origin: 'https://elsewhere.invalid' } })).statusCode, 403);
  await command({ action: 'end' });
  assert.equal((await options()).meetings.items[0]?.phase, 'ended');
  await command({ action: 'exit' });

  await app.close();
  app = createApp({ databasePath });
  assert.deepEqual((await app.inject(recordUrl)).json(), updated);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/meetings/' + payload.meetingId })).statusCode, 204);
  const detached = (await app.inject(recordUrl)).json<AssignmentRecord>();
  assert.equal(detached.meetingId, null);
  assert.equal(detached.meetingTitle, updated.meetingTitle);
  assert.equal(detached.body, updated.body);
  assert.equal((await patch(updated.revision, { meetingId: null })).json().code, 'ASSIGNMENT_CONFLICT');
  const corrected = await patch(detached.revision, { meetingId: null, body: '保留并继续更正' });
  assert.equal(corrected.statusCode, 200, corrected.body);
  assert.equal(corrected.json().meetingTitle, updated.meetingTitle);
});

test('the meeting overview skill reads real local state and keeps an idempotent execution record', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-skill-'));
  const databasePath = join(directory, 'app.sqlite');
  let app = createApp({ databasePath });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const conversationId = randomUUID();
  assert.equal((await app.inject({ method: 'PUT', url: '/api/conversations/' + conversationId })).statusCode, 200);
  const catalog = await app.inject('/api/skills');
  assert.equal(catalog.statusCode, 200);
  const [definition] = catalog.json().skills;
  assert.equal(definition.id, meetingOverviewSkillId);
  assert.deepEqual(definition.input, []);
  assert.deepEqual(definition.output.map((field: { name: string }) => field.name), ['topic', 'speaker', 'phase', 'remainingMs']);

  const runs = '/api/skill-runs';
  const run = async (requestId = randomUUID()) => {
    const response = await app.inject({ method: 'POST', url: runs, payload: { requestId, skillId: meetingOverviewSkillId, conversationId, input: {} } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<SkillRun>();
  };
  const failed = await run();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.code, 'NO_CURRENT_MEETING');
  const inspection = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.equal(inspection.prepare('SELECT COUNT(*) AS count FROM meetings').get()?.count, 0);
  } finally {
    inspection.close();
  }
  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const commands = '/api/meetings/' + meeting.id + '/commands';
  const command = async (action: object) => {
    const response = await app.inject({ method: 'POST', url: commands, payload: { requestId: randomUUID(), expectedRevision: meeting.revision, ...action } });
    assert.equal(response.statusCode, 200, response.body);
    meeting = response.json<MeetingSnapshot>();
  };
  await command({ action: 'update-metadata', topic: '真实会议主题', speaker: '测试演讲人' });
  await command({ action: 'start' });
  await command({ action: 'countdown', operation: 'configure', durationMs: 60_000 });
  await command({ action: 'pause' });
  const requestId = randomUUID();
  const result = await run(requestId);
  assert.equal(result.status, 'completed');
  assert.equal(result.meetingId, meeting.id);
  assert.deepEqual(result.output, {
    topic: '真实会议主题', speaker: '测试演讲人', phase: 'paused', remainingMs: meeting.countdown.remainingMs,
  });
  assert.ok(result.durationMs >= 0);
  await command({ action: 'update-metadata', topic: '新主题', speaker: '测试演讲人' });
  assert.deepEqual(await run(requestId), result);
  const fresh = await run();
  assert.equal(fresh.output?.topic, '新主题');
  const listPath = runs + '?conversationId=' + conversationId;
  assert.deepEqual((await app.inject(listPath)).json().runs, [fresh, result, failed]);
  assert.equal((await app.inject({ url: runs, headers: { Origin: 'https://elsewhere.invalid' } })).statusCode, 403);

  await app.close();
  app = createApp({ databasePath });
  assert.deepEqual((await app.inject(listPath)).json().runs, [fresh, result, failed]);
  const meetingId = meeting.id;
  await command({ action: 'exit' });
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/meetings/' + meetingId })).statusCode, 204);
  assert.deepEqual((await app.inject(listPath)).json().runs, [failed]);
  const deletedReceipt = await app.inject({ method: 'POST', url: runs, payload: {
    requestId, skillId: meetingOverviewSkillId, conversationId, input: {},
  } });
  assert.equal(deletedReceipt.statusCode, 410);
  assert.deepEqual((await app.inject(listPath)).json().runs, [failed]);
});

test('the latest archive skill reads only saved meeting metadata and removes receipts with the archive', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-archive-skill-'));
  const databasePath = join(directory, 'app.sqlite');
  const app = createApp({ databasePath });
  const db = new DatabaseSync(databasePath);
  t.after(async () => {
    db.close();
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const conversationId = randomUUID();
  assert.equal((await app.inject({ method: 'PUT', url: '/api/conversations/' + conversationId })).statusCode, 200);
  const skillId = latestMeetingArchiveSkillId;
  const runs = '/api/skill-runs';
  const invoke = (requestId: string, selectedSkill: SkillRun['skillId'] = skillId) => app.inject({
    method: 'POST', url: runs, payload: { requestId, skillId: selectedSkill, conversationId, input: {} },
  });
  const run = async (requestId = randomUUID()) => {
    const response = await invoke(requestId);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<SkillRun>();
  };

  const empty = await run();
  assert.equal(empty.error?.code, 'NO_ARCHIVED_MEETING');
  assert.equal(empty.meetingId, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM meetings').get()?.count, 0);
  const catalog = (await app.inject('/api/skills')).json().skills;
  assert.equal(catalog.find((skill: { id: string }) => skill.id === skillId)?.version, '1.0.0');

  let meeting = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const command = async (fields: object) => {
    const response = await app.inject({
      method: 'POST', url: '/api/meetings/' + meeting.id + '/commands',
      payload: { requestId: randomUUID(), expectedRevision: meeting.revision, ...fields },
    });
    assert.equal(response.statusCode, 200, response.body);
    meeting = response.json<MeetingSnapshot>();
  };
  await command({ action: 'update-metadata', topic: '上一次会议', speaker: '甲' });
  await command({ action: 'start' });
  await command({ action: 'end' });
  const firstArchiveId = meeting.id;
  const firstArchive = await run();
  assert.equal(firstArchive.meetingId, firstArchiveId);
  assert.deepEqual(firstArchive.output, {
    topic: '上一次会议', speaker: '甲', startedAt: meeting.startedAt, endedAt: meeting.endedAt,
    recording: 'none', transcript: 'none', minutes: 'none',
  });
  await command({ action: 'exit' });
  await command({ action: 'update-metadata', topic: '最新归档会议', speaker: '乙' });
  await command({ action: 'start' });
  const stillRunning = await run();
  assert.equal(stillRunning.meetingId, firstArchiveId);
  await command({ action: 'end' });
  const latestId = meeting.id;
  const segmentId = randomUUID();
  const savedMinutes = {
    text: '会议纪要正文样本', revision: 1, updatedAt: Date.now(), transcriptIncomplete: false,
    coverage: { segmentCount: 1, firstSegmentId: segmentId, lastSegmentId: segmentId, startMs: 1, endMs: 2 },
  };
  const version = JSON.stringify({ ...savedMinutes, kind: 'incremental' });
  db.prepare(`INSERT INTO meeting_recordings (meeting_id, status, generation, next_sequence, byte_count)
    VALUES (?, 'stopped', 1, 1, 3200)`).run(latestId);
  const addGap = db.prepare('INSERT INTO recording_gaps (meeting_id, started_at, ended_at, reason) VALUES (?, 1, 2, ?)');
  addGap.run(latestId, 'paused');
  db.prepare("INSERT INTO meeting_caption_transcripts VALUES (?, 'open', 0)").run(latestId);
  db.prepare('INSERT INTO meeting_caption_segments (id, meeting_id, start_ms, end_ms, text) VALUES (?, ?, 1, 2, ?)').run(segmentId, latestId, '定稿字幕正文样本');
  db.prepare("INSERT INTO meeting_minutes (meeting_id, provider_id, status, version_json, error, final_requested) VALUES (?, 'local-model', 'finalizing', NULL, NULL, 1)").run(latestId);

  const requestId = randomUUID();
  const latest = await run(requestId);
  assert.equal(latest.meetingId, latestId);
  assert.deepEqual(latest.output, {
    topic: '最新归档会议', speaker: '乙', startedAt: meeting.startedAt, endedAt: meeting.endedAt,
    recording: 'complete', transcript: 'partial', minutes: 'none',
  });
  assert.equal(db.prepare('SELECT status FROM meeting_caption_transcripts WHERE meeting_id = ?').get(latestId)?.status, 'open');
  assert.equal((await invoke(requestId, meetingOverviewSkillId)).statusCode, 409);

  addGap.run(latestId, 'interrupted');
  db.prepare("UPDATE meeting_caption_transcripts SET status = 'stopped' WHERE meeting_id = ?").run(latestId);
  const updateMinutes = db.prepare('UPDATE meeting_minutes SET status = ?, version_json = ? WHERE meeting_id = ?');
  updateMinutes.run('ready', version, latestId);
  const updated = await run();
  assert.deepEqual(updated.output, { ...latest.output, recording: 'partial', transcript: 'complete', minutes: 'draft' });
  updateMinutes.run('error', version, latestId);
  assert.deepEqual((await run()).output, updated.output);
  updateMinutes.run('finalizing', version, latestId);
  assert.deepEqual((await run()).output, updated.output);
  updateMinutes.run('error', null, latestId);
  const failedMinutes = await run();
  assert.deepEqual(failedMinutes.output, { ...updated.output, minutes: 'failed' });
  updateMinutes.run('final', JSON.stringify({ ...savedMinutes, kind: 'final' }), latestId);
  const final = await run();
  assert.deepEqual(final.output, { ...updated.output, minutes: 'final' });
  assert.deepEqual(await run(requestId), latest);

  await command({ action: 'exit' });
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/meetings/' + latestId })).statusCode, 204);
  const saved = (await app.inject(runs + '?conversationId=' + conversationId)).json().runs;
  assert.deepEqual(saved, [stillRunning, firstArchive, empty]);
  const deleted = await invoke(requestId);
  assert.equal(deleted.statusCode, 410);
  assert.equal(deleted.json().code, 'SKILL_RUN_REMOVED');
  assert.equal((await run()).meetingId, firstArchiveId);
});

function memoryApp(t: TestContext) {
  const app = createApp({ databasePath: ':memory:' });
  t.after(() => app.close());
  return app;
}

test('GET returns the initial preferences', async (t) => {
  const response = await memoryApp(t).inject({ method: 'GET', url: path });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), initialPreferences);
});

test('student records and import previews are only available on the local application origin', async (t) => {
  const app = memoryApp(t);
  const students = await app.inject('/api/students');
  assert.equal(students.statusCode, 200);
  assert.deepEqual(students.json(), {
    columns: [], students: [], total: 0, page: 1, pageSize: 30, rosterVersion: 0,
    fieldRoles: { name: '姓名', class: '班级' },
  });
  assert.equal(students.headers['cache-control'], 'no-store');

  const upload = {
    method: 'POST' as const,
    url: '/api/imports',
    payload: Buffer.from('姓名\n学生样例\n'),
    headers: { 'content-type': 'application/octet-stream', 'x-import-name': 'students.csv' },
  };
  const blocked = await app.inject({
    ...upload,
    headers: { ...upload.headers, host: '127.0.0.1:4174', origin: 'http://external.test' },
  });
  assert.equal(blocked.statusCode, 403);
  const preview = await app.inject(upload);
  assert.equal(preview.statusCode, 201);
  assert.equal(preview.json().sheets[0].rows[0].values[0], '学生样例');

  const created = await app.inject({ method: 'POST', url: '/api/students', payload: { requestId: 'student', values: { 姓名: '学生样例' } } });
  assert.equal(created.statusCode, 201, created.body);
  const { id, revision } = created.json();
  const { rosterVersion } = (await app.inject('/api/students')).json();
  for (const route of [
    { url: `/api/students/${id}`, payload: { expectedRevision: revision } },
    { url: '/api/students', payload: { expectedRosterVersion: rosterVersion } },
  ]) {
    const remove = await app.inject({
      method: 'DELETE', ...route, headers: { host: '127.0.0.1:4174', origin: 'http://external.test' },
    });
    assert.equal(remove.statusCode, 403, remove.body);
  }
  assert.equal((await app.inject('/api/students')).json().total, 1);
});

test('local archive routes expose ended records and require exit before deletion', async (t) => {
  const app = memoryApp(t);
  const initial = (await app.inject('/api/meetings/current')).json<MeetingSnapshot>();
  const url = '/api/meetings/' + initial.id;
  const command = async (state: MeetingSnapshot, action: 'start' | 'end' | 'exit') => {
    const result = await app.inject({
      method: 'POST',
      url: url + '/commands',
      payload: { action, expectedRevision: state.revision, requestId: 'archive-' + action },
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<MeetingSnapshot>();
  };
  assert.equal((await app.inject(url + '/materials')).statusCode, 409);
  assert.equal((await app.inject({ method: 'HEAD', url: url + '/export' })).statusCode, 409);

  const ended = await command(await command(initial, 'start'), 'end');
  const detail = await app.inject(url + '/materials');
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.headers['cache-control'], 'no-store');
  assert.equal(detail.json().meeting.id, initial.id);
  assert.equal(detail.json().canDelete, false);
  assert.deepEqual(detail.json().assets, []);
  assert.equal((await app.inject({ method: 'DELETE', url })).json().code, 'CURRENT_MEETING');

  const head = await app.inject({ method: 'HEAD', url: url + '/export' });
  assert.equal(head.statusCode, 200);
  assert.equal(head.rawPayload.length, 0);
  const zip = await app.inject(url + '/export');
  assert.equal(zip.statusCode, 200);
  assert.equal(zip.headers['cache-control'], 'no-store');
  assert.equal(zip.headers['content-type'], 'application/zip');
  assert.match(String(zip.headers['content-disposition']), /^attachment;/);
  assert.equal(zip.rawPayload.readUInt32LE(0), 0x04034b50);

  const next = await command(ended, 'exit');
  assert.equal((await app.inject(url + '/materials')).json().canDelete, true);
  const blocked = await app.inject({
    method: 'DELETE', url, headers: { host: '127.0.0.1:4174', origin: 'http://external.test' },
  });
  assert.equal(blocked.statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 204);
  assert.equal((await app.inject(url + '/materials')).statusCode, 404);
  assert.equal((await app.inject(url + '/export')).statusCode, 404);
  assert.equal((await app.inject('/api/meetings/current')).json().id, next.id);
});

test('PATCH merges simultaneous changes to different preferences', async (t) => {
  const app = memoryApp(t);
  const patches = [{ theme: 'dark' }, { inspectorWidth: 480 }];

  const responses = await Promise.all(patches.map((payload) => (
    app.inject({ method: 'PATCH', url: path, payload })
  )));
  for (const response of responses) assert.equal(response.statusCode, 200);

  const saved = await app.inject({ method: 'GET', url: path });
  assert.deepEqual(saved.json(), { ...initialPreferences, ...Object.assign({}, ...patches) });
});

test('PATCH rejects invalid or unknown fields without changing preferences', async (t) => {
  const app = memoryApp(t);
  for (const payload of [
    { theme: 'blue' },
    { inspectorWidth: 52 },
    { inspectorWidth: 481 },
    { inspectorWidth: '316' },
    { inspectorWidth: 316.5 },
    { inspectorCollapsed: true },
    { sidebarWidth: 71 },
    { sidebarWidth: 241 },
    { sidebarWidth: 196.5 },
    { sidebarCollapsed: 1 },
    { navWidth: 200 },
    { navCollapsed: true },
    { historyWidth: 240 },
    { historyCollapsed: false },
    ['dark'],
    {},
  ]) {
    const response = await app.inject({ method: 'PATCH', url: path, payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json().code, 'INVALID_REQUEST');
  }

  const saved = await app.inject({ method: 'GET', url: path });
  assert.deepEqual(saved.json(), initialPreferences);
});

test('closing and reopening the database reruns the migration and preserves changes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-test-'));
  const databasePath = join(directory, 'app.sqlite');
  t.after(() => rm(directory, { recursive: true, force: true }));

  const firstApp = createApp({ databasePath });
  const changes = { theme: 'dark', inspectorWidth: 400 };
  try {
    const response = await firstApp.inject({ method: 'PATCH', url: path, payload: changes });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ...initialPreferences, ...changes });
  } finally {
    await firstApp.close();
  }

  const secondApp = createApp({ databasePath });
  try {
    const response = await secondApp.inject({ method: 'GET', url: path });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ...initialPreferences, ...changes });
  } finally {
    await secondApp.close();
  }
});

test('settings reject external hosts and cross-origin writes', async (t) => {
  const app = memoryApp(t);
  const externalHost = await app.inject({
    method: 'GET',
    url: path,
    headers: { host: 'external.test' },
  });
  assert.equal(externalHost.statusCode, 403);

  const crossOrigin = await app.inject({
    method: 'PATCH',
    url: path,
    headers: { host: '127.0.0.1:4174', origin: 'http://external.test' },
    payload: { theme: 'dark' },
  });
  assert.equal(crossOrigin.statusCode, 403);

  const sameOrigin = await app.inject({
    method: 'PATCH',
    url: path,
    headers: { host: '127.0.0.1:4174', origin: 'http://127.0.0.1:4174' },
    payload: { theme: 'dark' },
  });
  assert.equal(sameOrigin.statusCode, 200);
});


test('production serves speaker avatars on the main origin only from the fixed set', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-avatar-test-'));
  const app = createApp({ databasePath: ':memory:', distDirectory: directory });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const avatar = await app.inject('/avatars/bot-256.webp');
  assert.equal(avatar.statusCode, 200);
  assert.equal(avatar.headers['content-type'], 'image/webp');
  assert.equal(avatar.headers['cache-control'], 'public, max-age=604800');
  assert.equal(avatar.headers['x-content-type-options'], 'nosniff');
  assert.equal(avatar.rawPayload.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal((await app.inject('/avatars/student-9-128.webp')).statusCode, 404);
  assert.equal((await app.inject('/avatars/private.txt')).statusCode, 404);
  // 鲁宝宝叠加图层（入口页 9 张 /avatars/bot/bot-*.webp）：生产服务单独挂嵌套目录路由。
  for (const layer of ['bot-base', 'bot-pupils', 'bot-lid', 'bot-eyes-happy', 'bot-brow-l', 'bot-brow-r',
    'bot-mouth-smile', 'bot-mouth-grin', 'bot-mouth-o']) {
    const response = await app.inject(`/avatars/bot/${layer}.webp`);
    assert.equal(response.statusCode, 200, layer);
    assert.equal(response.headers['content-type'], 'image/webp');
    assert.equal(response.headers['cache-control'], 'public, max-age=604800');
    assert.equal(response.rawPayload.subarray(0, 4).toString('ascii'), 'RIFF');
  }
  assert.equal((await app.inject('/avatars/bot/private.txt')).statusCode, 404);
  assert.equal((await app.inject('/avatars/bot/other.webp')).statusCode, 404);
  assert.equal((await app.inject('/avatars/bot/..%2Fbot-base.webp')).statusCode, 404);
});

test('production serves the built page and allowed assets only', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-static-test-'));
  const assets = join(directory, 'assets');
  const app = createApp({ databasePath: ':memory:', distDirectory: directory });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(assets);
  await writeFile(join(directory, 'index.html'), '<div id="root"></div>');
  await writeFile(join(assets, 'index-abcdef12.js'), 'console.log("app");');
  await writeFile(join(assets, 'index-big.js'), `globalThis.big = "${'x'.repeat(4096)}";`);
  await writeFile(join(assets, 'index-abcdef12.css'), 'body { color: black; }');
  await writeFile(join(assets, 'private.txt'), 'private');

  const page = await app.inject('/');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'] ?? '', /^text\/html\b/);
  assert.equal(page.headers['cache-control'], 'no-cache');
  const script = await app.inject('/assets/index-abcdef12.js');
  assert.equal(script.statusCode, 200);
  assert.match(script.headers['content-type'] ?? '', /javascript/);
  assert.equal(script.headers['cache-control'], 'public, max-age=31536000, immutable');
  // 体量过小的产物不压，避免压缩头开销大于收益。
  assert.equal(script.headers['content-encoding'], undefined);
  const css = await app.inject('/assets/index-abcdef12.css');
  assert.equal(css.statusCode, 200);
  assert.match(css.headers['content-type'] ?? '', /^text\/css\b/);
  assert.equal(css.headers['cache-control'], 'public, max-age=31536000, immutable');
  // 弱网下主包必须走 gzip：网关只压 CSS，JS 裸传会让首屏等到几分钟。
  const bigRaw = await app.inject('/assets/index-big.js');
  assert.equal(bigRaw.statusCode, 200);
  assert.equal(bigRaw.headers['content-encoding'], undefined);
  assert.match(bigRaw.body, /globalThis\.big/);
  const bigGzip = await app.inject({ url: '/assets/index-big.js', headers: { 'accept-encoding': 'gzip, deflate, br' } });
  assert.equal(bigGzip.statusCode, 200);
  assert.equal(bigGzip.headers['content-encoding'], 'gzip');
  assert.equal(bigGzip.headers['vary'], 'Accept-Encoding');
  assert.ok(gunzipSync(bigGzip.rawPayload).toString('utf8').includes('globalThis.big'));
  for (const url of ['/api/unknown', '/assets/private.txt', '/assets/%2e%2e%2findex.html']) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 404, url);
  }
});

test('environment-provided qianwen key takes priority, never persists, and blocks page saves', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-env-credential-'));
  const databasePath = join(directory, 'app.sqlite');
  const fileKey = 'sk-test.OFFLINE.file-credential-key';
  const envKey = 'sk-test.OFFLINE.environment-credential-key';
  const settings = '/api/settings/captions';
  await mkdir(join(directory, 'secrets'), { recursive: true });
  await writeFile(join(directory, 'secrets', 'qwen-chat.key'), fileKey, { mode: 0o600 });

  const app = createApp({ databasePath, qianwenApiKey: envKey });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  const configured = await app.inject(settings);
  assert.equal(configured.json().qwenCredential, 'configured');
  assert.equal(configured.body.includes(envKey), false);
  assert.equal(configured.body.includes(fileKey), false);

  const managed = createQianwenCredential(databasePath, envKey);
  assert.equal(managed.read(), envKey);
  assert.throws(() => managed.save({ apiKey: 'sk-test.OFFLINE.attempted-write-key' }),
    { code: 'QIANWEN_CREDENTIAL_MANAGED', statusCode: 409 });

  const persisted = await readFile(join(directory, 'secrets', 'qwen-chat.key'), 'utf8');
  assert.equal(persisted.trim(), fileKey, 'environment key must not overwrite the secret file');

  await app.close();

  const fallback = createApp({ databasePath, qianwenApiKey: 'sk-sp-invalid-prefix-key' });
  t.after(async () => { try { await fallback.close(); } catch { /* already closed */ } });
  const fallbackStatus = await fallback.inject(settings);
  assert.equal(fallbackStatus.json().qwenCredential, 'configured', 'invalid env key falls back to file');
});

const cloudTestKey = 'sk-test.OFFLINE.cloud-bootstrap-credential';
const cloudTestPassword = 'cloud-test-password';
const cloudAllowedHost = 'meeting.example.test';
const cloudUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function cloudWorkspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-cloud-'));
  const distDirectory = join(directory, 'dist');
  await mkdir(join(distDirectory, 'assets'), { recursive: true });
  await writeFile(join(distDirectory, 'index.html'), '<!doctype html><title>mylubaobao</title>');
  await writeFile(join(distDirectory, 'assets', 'app.js'), 'void 0;');
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return { directory, distDirectory, databasePath: join(directory, 'app.sqlite') };
}

function openCloudApp(databasePath: string, distDirectory: string, key: string | null = cloudTestKey) {
  return createApp({
    databasePath, distDirectory,
    cloudMode: true, adminAuth: createLocalAdminAuth(join(databasePath, '..', 'admin-auth.json')),
    allowedHost: cloudAllowedHost,
    ...(key ? { qianwenApiKey: key } : {}),
  });
}

async function cloudAuthHeaders(app: ReturnType<typeof createApp>) {
  // 云端已与本地一致：首次部署先进设置管理员密码，此后用密码登录。
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: cloudTestPassword } });
  const response = setup.statusCode === 200
    ? setup
    : await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: cloudTestPassword } });
  assert.equal(response.statusCode, 200, response.body);
  const token = /mylubaobao_access=([a-f0-9]{64})/.exec(String(response.headers['set-cookie']))?.[1];
  assert.ok(token);
  return { cookie: `mylubaobao_access=${token}` };
}

test('云端字幕默认走千问引擎，本机仍默认本机引擎', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const cloud = openCloudApp(databasePath, distDirectory);
  t.after(() => cloud.close());
  const auth = await cloudAuthHeaders(cloud);
  const cloudCaption = await cloud.inject({ url: '/api/settings/captions', headers: auth });
  assert.equal(cloudCaption.statusCode, 200);
  assert.equal((cloudCaption.json() as { source: string }).source, 'qwen', '云端默认千问字幕');
  assert.equal((cloudCaption.json() as { qwenCredential: string }).qwenCredential, 'configured');

  const localDirectory = await mkdtemp(join(tmpdir(), 'mylubaobao-local-caption-'));
  t.after(async () => { await rm(localDirectory, { recursive: true, force: true }); });
  const local = createApp({ databasePath: join(localDirectory, 'app.sqlite') });
  t.after(() => local.close());
  assert.equal(((await local.inject('/api/settings/captions')).json() as { source: string }).source, 'native', '本机默认本机字幕');
});

test('云端公网参与者入口：同域名 /p 免口令可加入、提问，且邀请码鉴权', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const app = openCloudApp(databasePath, distDirectory);
  t.after(() => app.close());
  const headers = await cloudAuthHeaders(app);

  const meeting = (await app.inject({ url: '/api/meetings/current', headers })).json<MeetingSnapshot>();
  const meetingPath = '/api/meetings/' + meeting.id;
  assert.equal((await app.inject({ method: 'POST', url: meetingPath + '/commands', headers, payload: {
    requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start',
  } })).statusCode, 200);

  const opened = await app.inject({ method: 'POST', url: meetingPath + '/interaction/public-entry', headers });
  assert.equal(opened.statusCode, 200, opened.body);
  const snapshot = opened.json() as { entry: InteractionEntry | null; origin: string | null };
  assert.ok(snapshot.entry, '应生成公网入口');
  assert.ok(snapshot.entry!.url.includes('/p#'), '入口应指向同域名 /p');
  assert.equal(snapshot.origin, 'https://' + cloudAllowedHost);
  const invite = snapshot.entry!.url.split('#')[1];
  assert.match(invite, /^[A-Za-z0-9_-]{24}$/);

  // 参与者无需访问口令即可加载页面与资源。
  assert.equal((await app.inject({ url: '/p' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/participant.css' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/participant.js' })).statusCode, 200);

  // 错误邀请码被拒绝，正确邀请码可加入并拿到 token。
  const bad = await app.inject({ method: 'POST', url: '/api/participant/join', payload: { invite: 'x'.repeat(24) } });
  assert.equal(bad.statusCode, 410, bad.body);
  const joined = await app.inject({ method: 'POST', url: '/api/participant/join', payload: { invite } });
  assert.equal(joined.statusCode, 200, joined.body);
  const token = (joined.json() as { token: string }).token;
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);
  const state = await app.inject({ url: '/api/participant/state', headers: { authorization: 'Bearer ' + token } });
  assert.equal(state.statusCode, 200, state.body);

  // 纪要免共享：已加入手机直接可读纪要接口，entry 快照不再包含纪要共享开关。
  const entrySnapshot = await app.inject({ url: meetingPath + '/interaction/entry', headers });
  assert.equal(entrySnapshot.statusCode, 200, entrySnapshot.body);
  assert.equal(Object.hasOwn(entrySnapshot.json(), 'minutesShared'), false);
  const minutes = await app.inject({ url: '/api/participant/minutes', headers: { authorization: 'Bearer ' + token } });
  assert.equal(minutes.statusCode, 200, minutes.body);
  const stateAfter = await app.inject({ url: '/api/participant/state', headers: { authorization: 'Bearer ' + token } });
  assert.equal(stateAfter.statusCode, 200, stateAfter.body);

  // 关闭公网入口后邀请码再次失效。
  assert.equal((await app.inject({ method: 'DELETE', url: meetingPath + '/interaction/public-entry', headers })).statusCode, 200);
  const revoked = await app.inject({ method: 'POST', url: '/api/participant/join', payload: { invite } });
  assert.equal(revoked.statusCode, 410);
});

test('云端空库启动自动补齐千问配置，重启幂等且不覆盖用户配置', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  let app = openCloudApp(databasePath, distDirectory);
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } });

  const seeded = providerRows(databasePath);
  assert.equal(seeded.length, 1, '空库启动应写入一条默认千问配置');
  const provider = { id: seeded[0].id, revision: seeded[0].revision, ...JSON.parse(seeded[0].configuration_json) };
  assert.match(provider.id, cloudUuid, '默认配置必须使用合法 UUID，否则无法定位默认配置');
  assert.equal(provider.name, '千问 AI 平台（云端默认）');
  assert.equal(provider.baseUrl, qianwenBaseUrl);
  assert.equal(provider.modelId, qianwenDefaultModelId);
  assert.equal(provider.credentialRef, qianwenCredentialRef);
  assert.deepEqual(provider.capabilities, ['chat']);
  assert.equal(provider.revision, 1);
  assert.equal(seeded[0].configuration_json.includes(cloudTestKey), false, '配置记录不得包含 Key 明文');
  await app.close();

  // 模拟沙箱重启：同一 SQLite 重新启动，不重复写入也不改 revision。
  app = openCloudApp(databasePath, distDirectory);
  const restarted = providerRows(databasePath);
  assert.equal(restarted.length, 1);
  assert.equal(restarted[0].revision, 1);
  await app.close();

  // 用户自行保存的配置在重启后必须原样保留。
  app = openCloudApp(databasePath, distDirectory);
  const customId = randomUUID();
  seedProvider(databasePath, customId, {
    name: '自定义千问', protocol: 'openai-compatible', capabilities: ['chat'],
    baseUrl: qianwenBaseUrl, modelId: qianwenDefaultModelId, credentialRef: qianwenCredentialRef,
  });
  await app.close();

  app = openCloudApp(databasePath, distDirectory);
  const afterUserSave = providerRows(databasePath);
  assert.equal(afterUserSave.length, 2);
  const custom = afterUserSave.find(item => item.id === customId);
  assert.ok(custom);
  assert.equal(JSON.parse(custom.configuration_json).name, '自定义千问');
  assert.equal(custom.revision, 1);
  assert.equal(afterUserSave.filter(item => JSON.parse(item.configuration_json).name === '千问 AI 平台（云端默认）').length, 1);
});

test('云端未注入 Key 或本机模式都不会自动写入模型配置', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const withoutKey = openCloudApp(databasePath, distDirectory, null);
  t.after(async () => { try { await withoutKey.close(); } catch { /* already closed */ } });
  assert.deepEqual(providerRows(databasePath), []);

  const localDirectory = await mkdtemp(join(tmpdir(), 'mylubaobao-local-cloud-compare-'));
  t.after(async () => { await rm(localDirectory, { recursive: true, force: true }); });
  const localPath = join(localDirectory, 'app.sqlite');
  const local = createApp({ databasePath: localPath, qianwenApiKey: cloudTestKey });
  t.after(async () => { try { await local.close(); } catch { /* already closed */ } });
  assert.deepEqual(providerRows(localPath), [], '本机模式行为不得改变');
});

test('云端鉴权完整链路与本地一致：首次设密、未登录 401、密码登录、会话、登出', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const app = openCloudApp(databasePath, distDirectory);
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } });

  assert.equal((await app.inject(authProbePath)).statusCode, 401);
  // 首页直接给前端壳（前端渲染首次设密 / 身份选择页），不再返回独立访问口令页。
  const home = await app.inject('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /<title>mylubaobao<\/title>/);
  assert.doesNotMatch(home.body, /访问口令/);
  assert.equal((await app.inject('/assets/app.js')).statusCode, 200, '静态资源无需登录');
  const beforeSetup = (await app.inject('/api/auth/session')).json() as { initialized: boolean };
  assert.equal(beforeSetup.initialized, false, '云端首次部署需先设置管理员密码');

  const wrong = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'wrong-password' } });
  assert.equal(wrong.statusCode, 401);

  const first = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: { 'x-forwarded-proto': 'https' },
    payload: { password: cloudTestPassword } });
  assert.equal(first.statusCode, 200, first.body);
  const firstCookie = String(first.headers['set-cookie']);
  const firstToken = /mylubaobao_access=([a-f0-9]{64})/.exec(firstCookie)?.[1];
  assert.ok(firstToken);
  assert.equal((await app.inject({ url: authProbePath, headers: { cookie: `mylubaobao_access=${firstToken}` } })).statusCode, 200);

  const login = await app.inject({ method: 'POST', url: '/api/auth/login',
    headers: { 'x-forwarded-proto': 'https' }, payload: { password: cloudTestPassword } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = String(login.headers['set-cookie']);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  const token = /mylubaobao_access=([a-f0-9]{64})/.exec(cookie)?.[1];
  assert.ok(token);

  const headers = { cookie: `mylubaobao_access=${token}` };
  assert.equal((await app.inject({ url: authProbePath, headers })).statusCode, 200);
  const session = await app.inject({ url: '/api/auth/session', headers });
  assert.equal(session.statusCode, 200);
  const state = session.json() as { authenticated: boolean; initialized: boolean; cloudMode: boolean; localOnly: string[] };
  assert.equal(state.authenticated, true);
  assert.equal(state.initialized, true);
  assert.equal(state.cloudMode, true);
  assert.ok(!state.localOnly.includes('participant-entry'), '云端已支持手机参与者入口，不应再降级');

  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout' });
  assert.equal(logout.statusCode, 200);
  assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
});

test('云端仅接受公网同源 HTTPS Origin，反代改写 Host 不影响判断', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const app = openCloudApp(databasePath, distDirectory);
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } });

  const internalHost = { host: 'internal-sandbox:3000' };
  const sameOrigin = await app.inject({ url: '/', headers: { ...internalHost, origin: `https://${cloudAllowedHost}` } });
  assert.equal(sameOrigin.statusCode, 200);
  for (const origin of ['https://evil.example.com', `http://${cloudAllowedHost}`, 'null']) {
    const response = await app.inject({ url: '/', headers: { ...internalHost, origin } });
    assert.equal(response.statusCode, 403, `Origin ${origin} 应被拒绝`);
  }
  assert.equal((await app.inject({ url: '/', headers: internalHost })).statusCode, 200, '无 Origin 的请求放行');
});

test('就绪探针 /api/healthz 在云端无需登录且返回 ok', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const app = openCloudApp(databasePath, distDirectory);
  t.after(async () => { try { await app.close(); } catch { /* already closed */ } });

  const response = await app.inject({ url: '/api/healthz', headers: { host: cloudAllowedHost } });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { status: string; mode: string; cloudMode: boolean; uptime: number };
  assert.equal(body.status, 'ok');
  assert.equal(body.mode, 'cloud');
  assert.equal(body.cloudMode, true);
  assert.ok(typeof body.uptime === 'number' && body.uptime >= 0);
  // 对照：真正的管理 API 仍需登录，探针不放宽其他接口。
  assert.equal((await app.inject({ url: path, headers: { host: cloudAllowedHost } })).statusCode, 401);
});

test('完全公开云端模式：无需口令即可进入管理端，会话显示已认证', async t => {
  const { databasePath, distDirectory } = await cloudWorkspace(t);
  const app = createApp({
    databasePath, distDirectory, cloudMode: true, publicAccess: true,
    allowedHost: cloudAllowedHost, qianwenApiKey: cloudTestKey,
  });
  t.after(() => app.close());

  // 管理 API 与首页都无需口令。
  assert.equal((await app.inject({ url: authProbePath })).statusCode, 200);
  const home = await app.inject('/');
  assert.equal(home.statusCode, 200);
  assert.doesNotMatch(home.body, /访问口令/);

  // 会话接口仍可用，并报告已认证与云端模式。
  const session = await app.inject('/api/auth/session');
  assert.equal(session.statusCode, 200);
  const state = session.json() as { authenticated: boolean; cloudMode: boolean };
  assert.equal(state.authenticated, true);
  assert.equal(state.cloudMode, true);

  // 完全公开不注册口令路由：请求登录接口不会被误当成鉴权入口。
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login',
    payload: { password: cloudTestPassword } })).statusCode, 404);

  // 同源 Origin 防护在公开模式下依然生效。
  const crossOrigin = await app.inject({ url: authProbePath,
    headers: { origin: 'https://evil.example.com' } });
  assert.equal(crossOrigin.statusCode, 403);
});

test('本机管理员登录链路：首次设密、会话放行、改密失效、登出', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-local-admin-'));
  const app = createApp({
    databasePath: join(directory, 'app.sqlite'),
    adminAuth: createLocalAdminAuth(join(directory, 'admin-auth.json')),
  });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  const initial = (await app.inject('/api/auth/session')).json();
  assert.deepEqual(initial, { authenticated: false, initialized: false, cloudMode: false });
  assert.equal((await app.inject('/api/healthz')).statusCode, 200);
  assert.equal((await app.inject('/p')).statusCode, 404, '参与端页面路径不受管理员登录闸门拦截');
  assert.equal((await app.inject('/participant.css')).statusCode, 404, '参与端资源路径不受管理员登录闸门拦截');
  assert.equal((await app.inject(authProbePath)).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'any-password' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'short' } })).statusCode, 400);

  const first = 'first-password-2026';
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: first } });
  assert.equal(setup.statusCode, 200, setup.body);
  const firstCookie = String(setup.headers['set-cookie']);
  assert.match(firstCookie, /HttpOnly/);
  assert.match(firstCookie, /SameSite=Lax/);
  assert.match(firstCookie, /Max-Age=604800/);
  const firstToken = /mylubaobao_access=([a-f0-9]{64})/.exec(firstCookie)?.[1];
  assert.ok(firstToken);
  const firstHeaders = { cookie: `mylubaobao_access=${firstToken}` };
  assert.equal((await app.inject({ url: authProbePath, headers: firstHeaders })).statusCode, 200);
  assert.deepEqual((await app.inject({ url: '/api/auth/session', headers: firstHeaders })).json(), {
    authenticated: true, initialized: true, cloudMode: false,
  });
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: first } })).statusCode, 409);

  const second = 'second-password-2026';
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/password', headers: firstHeaders,
    payload: { currentPassword: 'wrong-password', newPassword: second } })).statusCode, 401);
  const changed = await app.inject({ method: 'POST', url: '/api/auth/password', headers: firstHeaders,
    payload: { currentPassword: first, newPassword: second } });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal((await app.inject({ url: authProbePath, headers: firstHeaders })).statusCode, 401, '改密后旧会话必须失效');
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: first } })).statusCode, 401);
  const relogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password: second } });
  assert.equal(relogin.statusCode, 200);
  const newToken = /mylubaobao_access=([a-f0-9]{64})/.exec(String(relogin.headers['set-cookie']))?.[1];
  assert.ok(newToken);
  assert.equal((await app.inject({ url: authProbePath, headers: { cookie: `mylubaobao_access=${newToken}` } })).statusCode, 200);

  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout' });
  assert.equal(logout.statusCode, 200);
  assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
});

test('讲台配对：6 位码换取仅讲台会话，设备授权跨场次有效，轮换/撤销/退出讲台即失效，结束态保留总结画面', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-stage-pairing-'));
  const app = createApp({
    databasePath: join(directory, 'app.sqlite'),
    adminAuth: createLocalAdminAuth(join(directory, 'admin-auth.json')),
  });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const codePattern = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'stage-pair-2026' } });
  assert.equal(setup.statusCode, 200, setup.body);
  const adminToken = /mylubaobao_access=([a-f0-9]{64})/.exec(String(setup.headers['set-cookie']))?.[1];
  assert.ok(adminToken);
  const admin = { cookie: `mylubaobao_access=${adminToken}` };
  // 主讲人账号登录：验证配对/续连不会清掉同浏览器的主讲人会话。
  const speakerAccount = await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '主讲李老师', username: 'stage-speaker', password: 'speaker-pass-1', role: 'speaker',
  } });
  assert.equal(speakerAccount.statusCode, 201, speakerAccount.body);
  const speakerLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: {
    username: 'stage-speaker', password: 'speaker-pass-1',
  } });
  assert.equal(speakerLogin.statusCode, 200, speakerLogin.body);
  const speakerStaffToken = /mylubaobao_staff=([A-Za-z0-9_-]+)/.exec(String(speakerLogin.headers['set-cookie']))?.[1];
  assert.ok(speakerStaffToken);
  const stageHeaders = (response: { headers: Record<string, unknown> }) => {
    const raw = String(response.headers['set-cookie']);
    assert.match(raw, /mylubaobao_stage=[A-Za-z0-9_-]{20,64}/);
    assert.match(raw, /mylubaobao_access=;/, '配对成功退出管理员账号会话');
    assert.match(raw, /mylubaobao_staff=;/, '配对成功退出人员账号会话');
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Lax/);
    const token = /mylubaobao_stage=([A-Za-z0-9_-]+)/.exec(raw)?.[1];
    assert.ok(token);
    return { cookie: `mylubaobao_stage=${token}` };
  };

  assert.deepEqual((await app.inject({ url: '/api/stage/pairing', headers: admin })).json(),
    { active: false, code: null, createdAt: null });
  assert.equal((await app.inject('/api/meetings/current')).statusCode, 401, '没有会话看不到讲台数据');

  const created = await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin });
  assert.equal(created.statusCode, 200, created.body);
  const { code } = created.json() as { code: string };
  assert.match(code, codePattern);
  assert.deepEqual((await app.inject({ url: '/api/stage/pairing', headers: admin })).json(),
    { active: true, code, createdAt: (created.json() as { createdAt: number }).createdAt });

  const wrongCode = code === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  const wrong = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: wrongCode } });
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().code, 'PAIRING_INVALID');
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: '000000' } })).statusCode, 401);

  // 同一浏览器已登录主讲人账号时，配对保留同浏览器的主讲人账号会话（同一讲台端）
  const speakerPaired = await app.inject({ method: 'POST', url: '/api/stage/pair',
    headers: { cookie: `mylubaobao_staff=${speakerStaffToken}` }, payload: { code } });
  assert.equal(speakerPaired.statusCode, 200, speakerPaired.body);
  const speakerPairedCookies = String(speakerPaired.headers['set-cookie']);
  assert.match(speakerPairedCookies, /mylubaobao_stage=/);
  assert.match(speakerPairedCookies, /mylubaobao_access=;/, '配对清管理员会话');
  assert.ok(!speakerPairedCookies.includes('mylubaobao_staff=;'), '同浏览器主讲人账号会话保留');
  const speakerStageToken = /mylubaobao_stage=([A-Za-z0-9_-]+)/.exec(speakerPairedCookies)?.[1];
  const speakerBoth = await app.inject({ url: '/api/auth/session',
    headers: { cookie: `mylubaobao_stage=${speakerStageToken}; mylubaobao_staff=${speakerStaffToken}` } });
  assert.equal(speakerBoth.json().role, 'speaker', '主讲人账号配对应保留原账号身份');

  // 另一台设备用同一配对码配对（大小写与空格不敏感）：讲台同一时刻只允许一个，新配对顶替旧讲台；
  // 旧讲台设备、旧续连令牌与异地主讲人账号会话立即失效。
  const paired = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: ' ' + code.toLowerCase() + ' ' } });
  assert.equal(paired.statusCode, 200, paired.body);
  const stage = stageHeaders(paired);
  // 配对成功随响应返回一次续连令牌：Cookie 闪退丢失或换场后凭它免配对码恢复讲台会话
  const resumeToken = (paired.json() as { token: string }).token;
  assert.match(resumeToken, /^[A-Za-z0-9_-]{20,64}$/, '配对响应返回续连令牌');
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: { cookie: `mylubaobao_stage=${speakerStageToken}` } })).statusCode, 401,
    '新配对让旧讲台设备失效');
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: (speakerPaired.json() as { token: string }).token } })).statusCode, 401,
    '新配对让旧讲台续连令牌失效');
  assert.equal((await app.inject({ url: '/api/stage/pairing', headers: { cookie: `mylubaobao_staff=${speakerStaffToken}` } })).statusCode, 401,
    '新配对让异地主讲人账号会话失效');
  const resumed = await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeToken } });
  assert.equal(resumed.statusCode, 200, resumed.body);
  const resumedCookies = String(resumed.headers['set-cookie']);
  assert.match(resumedCookies, /mylubaobao_stage=[A-Za-z0-9_-]{20,64}/, '续连重签讲台 Cookie');
  assert.match(resumedCookies, /mylubaobao_access=;/, '续连清除管理员账号会话');
  const resumedStage = resumedCookies.split(';')[0];
  assert.deepEqual((await app.inject({ url: '/api/auth/session', headers: { cookie: resumedStage } })).json(),
    { authenticated: true, initialized: true, cloudMode: false, stageOnly: true }, '续连后直接识别为讲台会话');
  const badResume = await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: 'x'.repeat(32) } });
  assert.equal(badResume.statusCode, 401);
  assert.equal(badResume.json().code, 'STAGE_RESUME_INVALID');
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: {} })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: '/api/auth/session', headers: stage })).json(),
    { authenticated: true, initialized: true, cloudMode: false, stageOnly: true });
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stage })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/assets', headers: stage })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/preferences', headers: stage })).statusCode, 200);
  const meeting = (await app.inject({ url: '/api/meetings/current', headers: stage })).json<MeetingSnapshot>();

  // 讲台会话不能进入管理面：反馈列表、会议命令、配对管理、系统设置
  const feed = await app.inject({ url: '/api/meetings/' + meeting.id + '/interaction/feed', headers: stage });
  assert.equal(feed.statusCode, 403);
  assert.equal(feed.json().code, 'STAGE_SESSION_ONLY');
  const command = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: stage,
    payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start' } });
  assert.equal(command.statusCode, 403);
  assert.equal((await app.inject({ url: '/api/stage/pairing', headers: stage })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: stage })).statusCode, 403);
  // 字幕来源偏好不进讲台会话白名单（讲台面板不再展示），仅管理员接口保留。
  const stageCaptionSettings = await app.inject({ url: '/api/settings/captions', headers: stage });
  assert.equal(stageCaptionSettings.statusCode, 403);
  assert.equal(stageCaptionSettings.json().code, 'STAGE_SESSION_ONLY');
  assert.equal((await app.inject({ url: '/api/meetings', headers: stage })).statusCode, 403);

  // 采音归属讲台端：管理员会话（控台）直接调用录音/字幕写接口一律拒绝，读状态仍可观察。
  const captureStart = (headers: Record<string, string>) => app.inject({
    method: 'POST', url: '/api/meetings/' + meeting.id + '/recording/start', headers, payload: { ownerId: randomUUID() },
  });
  const adminCapture = await captureStart(admin);
  assert.equal(adminCapture.statusCode, 403, adminCapture.body);
  assert.equal(adminCapture.json().code, 'STAGE_CAPTURE_ONLY');
  const adminTakeover = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/captions/takeover',
    headers: admin, payload: { ownerId: randomUUID() } });
  assert.equal(adminTakeover.statusCode, 403);
  assert.equal(adminTakeover.json().code, 'STAGE_CAPTURE_ONLY');
  assert.equal((await app.inject({ url: '/api/meetings/' + meeting.id + '/recording', headers: admin })).statusCode, 200,
    '管理员仍可只读观察录音状态');
  // 管理员同机打开讲台页：领取采音令牌后放行；讲台配对会话与主讲人本身即讲台端凭据。
  const tokenResponse = await app.inject({ method: 'POST', url: '/api/stage/capture-token', headers: admin });
  assert.equal(tokenResponse.statusCode, 200, tokenResponse.body);
  const captureToken = tokenResponse.json().token as string;
  assert.match(captureToken, /^[a-f0-9]{48}$/);
  const withToken = await captureStart({ ...admin, 'x-stage-capture': captureToken });
  assert.notEqual(withToken.statusCode, 403, withToken.body);
  assert.notEqual(withToken.json().code, 'STAGE_CAPTURE_ONLY');
  const stageCapture = await captureStart(stage);
  assert.notEqual(stageCapture.statusCode, 403, stageCapture.body);
  assert.notEqual(stageCapture.json().code, 'STAGE_CAPTURE_ONLY');

  // 讲台翻页上报：讲台配对会话与管理员都可写共享页码，教务组/非法参数被拒。
  const stagePage = await app.inject({ method: 'PATCH', url: '/api/meetings/' + meeting.id + '/course-page',
    headers: stage, payload: { page: 3 } });
  assert.equal(stagePage.statusCode, 200, stagePage.body);
  assert.equal(stagePage.json().coursePage.page, 3);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/meetings/' + meeting.id + '/course-page',
    headers: admin, payload: { page: 5 } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/meetings/' + meeting.id + '/course-page',
    headers: stage, payload: { page: 0 } })).statusCode, 400);

  // 轮换配对码：旧讲台会话与旧码立即失效
  const rotated = await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin });
  const next = rotated.json() as { code: string };
  assert.notEqual(next.code, code);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stage })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeToken } })).statusCode, 401,
    '换码后旧续连令牌失效');
  const pairedAgain = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: next.code } });
  assert.equal(pairedAgain.statusCode, 200, pairedAgain.body);
  const stage2 = stageHeaders(pairedAgain);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stage2 })).statusCode, 200);

  // 撤销：配对码与讲台会话立即失效
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/stage/pairing', headers: admin })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stage2 })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: next.code } })).statusCode, 401);
  const resumeNext = (pairedAgain.json() as { token: string }).token;
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeNext } })).statusCode, 401,
    '撤销配对后续连令牌失效');

  // 结束会议：配对状态归零、新码被拒；已配对的讲台在本场结束态仍可读当前会议以展示总结
  const third = (await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin })).json() as { code: string };
  const pairedThird = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: third.code } });
  assert.equal(pairedThird.statusCode, 200, pairedThird.body);
  const stage3 = stageHeaders(pairedThird);
  const resumeThird = (pairedThird.json() as { token: string }).token;
  const beforeStart = (await app.inject({ url: '/api/meetings/current', headers: admin })).json<MeetingSnapshot>();
  const start = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: admin,
    payload: { requestId: randomUUID(), expectedRevision: beforeStart.revision, action: 'start' } });
  const started = start.json<MeetingSnapshot>();
  const end = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: admin,
    payload: { requestId: randomUUID(), expectedRevision: started.revision, action: 'end' } });
  assert.equal(end.statusCode, 200, end.body);
  const ended = end.json<MeetingSnapshot>();
  assert.equal(ended.phase, 'ended');
  const stageEnded = await app.inject({ url: '/api/meetings/current', headers: stage3 });
  assert.equal(stageEnded.statusCode, 200, '结束态讲台仍可读取本场快照展示总结');
  const resumedEnded = await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeThird } });
  assert.equal(resumedEnded.statusCode, 200, '结束态仍可续连，重进讲台查看总结');
  assert.equal(stageEnded.json<MeetingSnapshot>().phase, 'ended');
  assert.deepEqual((await app.inject({ url: '/api/stage/pairing', headers: admin })).json(),
    { active: false, code: null, createdAt: null });
  const createEnded = await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin });
  assert.equal(createEnded.statusCode, 409);
  assert.equal(createEnded.json().code, 'MEETING_ENDED');
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: third.code } })).statusCode, 401);
  // 开始新课程（exit 换场）：讲台设备授权跨场次保持有效，自动进入新课程讲台
  const nextCourse = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: admin,
    payload: { requestId: randomUUID(), expectedRevision: ended.revision, action: 'exit' } });
  assert.equal(nextCourse.statusCode, 200, nextCourse.body);
  assert.notEqual(nextCourse.json<MeetingSnapshot>().id, meeting.id);
  const stageNext = await app.inject({ url: '/api/meetings/current', headers: stage3 });
  assert.equal(stageNext.statusCode, 200, '换场后已配对讲台仍可直接进入新课程');
  assert.equal(stageNext.json<MeetingSnapshot>().id, nextCourse.json<MeetingSnapshot>().id);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeThird } })).statusCode, 200,
    '换场后设备令牌仍可续连');

  // 讲台退出登录：撤销本机设备授权并清除讲台 Cookie，旧 Cookie 与设备令牌立即失效
  const stageLogout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: stage3 });
  assert.equal(stageLogout.statusCode, 200, stageLogout.body);
  assert.match(String(stageLogout.headers['set-cookie']), /mylubaobao_stage=;.*Max-Age=0/);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stage3 })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/resume', payload: { token: resumeThird } })).statusCode, 401,
    '退出讲台后设备令牌失效');
});

test('常驻人员：教务组只进档案库、主讲人只进讲台，管理员管理账号并即时撤销', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-staff-'));
  const app = createApp({
    databasePath: join(directory, 'app.sqlite'),
    adminAuth: createLocalAdminAuth(join(directory, 'admin-auth.json')),
  });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'staff-admin-2026' } });
  assert.equal(setup.statusCode, 200, setup.body);
  const adminToken = /mylubaobao_access=([a-f0-9]{64})/.exec(String(setup.headers['set-cookie']))?.[1];
  assert.ok(adminToken);
  const admin = { cookie: `mylubaobao_access=${adminToken}` };
  const tokenFrom = (response: { headers: Record<string, unknown> }, name: string) => {
    const raw = String(response.headers['set-cookie']);
    assert.match(raw, new RegExp(name + '=[A-Za-z0-9_-]{20,64}'));
    const token = new RegExp(name + '=([A-Za-z0-9_-]+)').exec(raw)?.[1];
    assert.ok(token);
    return { cookie: `${name}=${token}` };
  };

  // 管理员用用户名 admin 仍按原密码登录；管理员一个身份只允许一个端：新登录让旧端 Cookie 立即失效。
  const adminLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'staff-admin-2026' } });
  assert.equal(adminLogin.statusCode, 200, adminLogin.body);
  const staleSession = (await app.inject({ url: '/api/auth/session', headers: admin })).json() as { authenticated: boolean; superseded?: boolean };
  assert.equal(staleSession.authenticated, false);
  assert.equal(staleSession.superseded, true, '被挤下线的旧端会话带 superseded 标记');
  assert.equal((await app.inject({ url: '/api/staff-accounts', headers: admin })).statusCode, 401, '旧管理员会话被新登录挤下线');
  const reloginToken = /mylubaobao_access=([a-f0-9]{64})/.exec(String(adminLogin.headers['set-cookie']))?.[1];
  assert.ok(reloginToken);
  admin.cookie = `mylubaobao_access=${reloginToken}`;
  assert.equal((await app.inject({ url: '/api/staff-accounts', headers: admin })).statusCode, 200);

  // 创建校验：非法输入 400、重复登录名 409
  assert.equal((await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '王老师', username: 'admin', password: 'teacher-pass-1', role: 'staff',
  } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '王老师', username: 'teacher', password: 'short', role: 'staff',
  } })).statusCode, 400);
  const teacherCreated = await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '教务王老师', username: 'teacher', password: 'teacher-pass-1', role: 'staff',
  } });
  assert.equal(teacherCreated.statusCode, 201, teacherCreated.body);
  const teacher = teacherCreated.json() as { id: string; username: string; role: string; enabled: boolean };
  assert.equal(teacher.role, 'staff');
  assert.equal(teacherCreated.body.includes('teacher-pass-1'), false);
  assert.equal(teacherCreated.body.includes('password_hash'), false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '李老师', username: 'teacher', password: 'teacher-pass-2', role: 'speaker',
  } })).statusCode, 409);
  const speakerCreated = await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '主讲李老师', username: 'speaker', password: 'speaker-pass-1', role: 'speaker',
  } });
  assert.equal(speakerCreated.statusCode, 201, speakerCreated.body);
  const speaker = speakerCreated.json() as { id: string };
  assert.deepEqual((await app.inject({ url: '/api/staff-accounts', headers: admin })).json<Array<{ username: string }>>()
    .map(item => item.username), ['teacher', 'speaker']);

  // 教务组登录：直接获得教务组角色，只能访问档案库接口
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'teacher', password: 'wrong-pass' } })).statusCode, 401);
  const staffLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'Teacher', password: 'teacher-pass-1' } });
  assert.equal(staffLogin.statusCode, 200, staffLogin.body);
  const staff = tokenFrom(staffLogin, 'mylubaobao_staff');
  assert.deepEqual((await app.inject({ url: '/api/auth/session', headers: staff })).json(),
    { authenticated: true, initialized: true, cloudMode: false, role: 'staff', name: '教务王老师' });
  assert.equal((await app.inject({ url: '/api/students', headers: staff })).statusCode, 200);
  const addedStudent = await app.inject({ method: 'POST', url: '/api/students', headers: staff,
    payload: { requestId: randomUUID(), values: { 姓名: '张三', 班级: '一班' } } });
  assert.equal(addedStudent.statusCode, 201, addedStudent.body);
  assert.equal((await app.inject({ url: '/api/assignment-stream', headers: staff })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/learner-roster/export', headers: staff })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings', headers: staff })).statusCode, 200);
  const meeting = (await app.inject({ url: '/api/meetings/current', headers: admin })).json<MeetingSnapshot>();
  // 结束当前会议形成可读的会议档案，教务组可查阅与导出
  const started = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: admin,
    payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start' } });
  assert.equal(started.statusCode, 200, started.body);
  const running = started.json<MeetingSnapshot>();
  const ended = await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: admin,
    payload: { requestId: randomUUID(), expectedRevision: running.revision, action: 'end' } });
  assert.equal(ended.statusCode, 200, ended.body);
  assert.equal((await app.inject({ url: '/api/meetings/' + meeting.id + '/materials', headers: staff })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings/' + meeting.id + '/minutes', headers: staff })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings/' + meeting.id + '/interaction/questions', headers: staff })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings/' + meeting.id + '/export', headers: staff })).statusCode, 200);
  const staffDenied = [
    await app.inject({ url: '/api/staff-accounts', headers: staff }),
    await app.inject({ url: '/api/meetings/current', headers: staff }),
    await app.inject({ url: '/api/stage/pairing', headers: staff }),
    await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: staff }),
    await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: staff,
      payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start' } }),
    await app.inject({ method: 'DELETE', url: '/api/meetings/' + meeting.id, headers: staff }),
    await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/minutes/retry', headers: staff }),
    await app.inject({ url: '/api/settings/captions', headers: staff }),
    await app.inject({ url: '/api/meetings/' + meeting.id + '/interaction/display', headers: staff }),
    await app.inject({ method: 'PATCH', url: '/api/staff-accounts/' + speaker.id, headers: staff, payload: { enabled: false } }),
    await app.inject({ method: 'DELETE', url: '/api/assignments/a1', headers: staff }),
    await app.inject({ method: 'DELETE', url: '/api/students/s1/learner/m1', headers: staff }),
  ];
  for (const response of staffDenied) {
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().code, 'ROLE_FORBIDDEN');
  }

  // 人员账号单端：同一账号再登录立刻作废旧会话，旧端回身份页并收到 superseded 标记。
  const staffRelogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'teacher', password: 'teacher-pass-1' } });
  assert.equal(staffRelogin.statusCode, 200, staffRelogin.body);
  const staleStaff = (await app.inject({ url: '/api/auth/session', headers: staff })).json() as { authenticated: boolean; superseded?: boolean };
  assert.equal(staleStaff.authenticated, false);
  assert.equal(staleStaff.superseded, true, '旧端会话带 superseded 标记');
  assert.equal((await app.inject({ url: '/api/students', headers: staff })).statusCode, 401, '旧人员账号会话被新登录挤下线');
  const staffNew = tokenFrom(staffRelogin, 'mylubaobao_staff');

  // 退出登录：cookie 清除且旧令牌立即失效
  const staffLogout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: staffNew });
  assert.equal(staffLogout.statusCode, 200);
  assert.match(String(staffLogout.headers['set-cookie']), /mylubaobao_staff=;.*Max-Age=0/);
  assert.equal((await app.inject({ url: '/api/students', headers: staffNew })).statusCode, 401);

  // 主讲人登录：只放行讲台放映接口，会话带 role=speaker 与 stageOnly
  const speakerLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-1' } });
  assert.equal(speakerLogin.statusCode, 200, speakerLogin.body);
  const speakerCookie = tokenFrom(speakerLogin, 'mylubaobao_staff');
  assert.deepEqual((await app.inject({ url: '/api/auth/session', headers: speakerCookie })).json(),
    { authenticated: true, initialized: true, cloudMode: false, stageOnly: true, role: 'speaker', name: '主讲李老师' });
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: speakerCookie })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/preferences', headers: speakerCookie })).statusCode, 200);
  const speakerDenied = [
    await app.inject({ url: '/api/students', headers: speakerCookie }),
    await app.inject({ url: '/api/meetings', headers: speakerCookie }),
    await app.inject({ url: '/api/staff-accounts', headers: speakerCookie }),
    await app.inject({ method: 'POST', url: '/api/meetings/' + meeting.id + '/commands', headers: speakerCookie,
      payload: { requestId: randomUUID(), expectedRevision: meeting.revision, action: 'start' } }),
    await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: speakerCookie }),
  ];
  for (const response of speakerDenied) {
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'ROLE_FORBIDDEN');
  }

  // 停用主讲人：旧会话立即失效；重新启用后旧令牌仍无效，必须重新登录
  const disabled = await app.inject({ method: 'PATCH', url: '/api/staff-accounts/' + speaker.id, headers: admin, payload: { enabled: false } });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().enabled, false);
  assert.equal((await app.inject({ url: '/api/auth/session', headers: speakerCookie })).json().authenticated, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-1' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/staff-accounts/' + speaker.id, headers: admin, payload: { enabled: true } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: speakerCookie })).statusCode, 401);

  // 重置密码：旧密码失效、新密码可登录；删除账号后无法再登录
  const speakerLogin2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-1' } });
  const speakerCookie2 = tokenFrom(speakerLogin2, 'mylubaobao_staff');
  const reset = await app.inject({ method: 'PATCH', url: '/api/staff-accounts/' + speaker.id, headers: admin, payload: { password: 'speaker-pass-2' } });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: speakerCookie2 })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-1' } })).statusCode, 401);
  const speakerLogin3 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-2' } });
  assert.equal(speakerLogin3.statusCode, 200, speakerLogin3.body);
  const speakerCookie3 = tokenFrom(speakerLogin3, 'mylubaobao_staff');
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/staff-accounts/' + speaker.id, headers: admin, payload: { role: 'staff' } })).statusCode, 400);
  const removed = await app.inject({ method: 'DELETE', url: '/api/staff-accounts/' + speaker.id, headers: admin });
  assert.equal(removed.statusCode, 204);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: speakerCookie3 })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'speaker', password: 'speaker-pass-2' } })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: '/api/staff-accounts', headers: admin })).json<Array<{ username: string }>>()
    .map(item => item.username), ['teacher']);
});

test('讲台只允许开启一个：单窗口租约后认领生效，管理员/主讲人进入讲台让已配对设备失效', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-stage-lease-'));
  const app = createApp({
    databasePath: join(directory, 'app.sqlite'),
    adminAuth: createLocalAdminAuth(join(directory, 'admin-auth.json')),
  });
  t.after(async () => {
    try { await app.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { password: 'stage-lease-2026' } });
  assert.equal(setup.statusCode, 200, setup.body);
  const adminToken = /mylubaobao_access=([a-f0-9]{64})/.exec(String(setup.headers['set-cookie']))?.[1];
  assert.ok(adminToken);
  const admin = { cookie: `mylubaobao_access=${adminToken}` };
  const lease = (path: string, clientId: string, headers: Record<string, string> = admin) =>
    app.inject({ method: 'POST', url: '/api/stage/' + path, headers, payload: { clientId } });

  // 同一讲台租约：后认领者生效，旧窗口心跳得知已被顶替；释放后不再活跃。
  assert.deepEqual((await lease('claim', 'window-a-0001')).json(), { active: true });
  assert.deepEqual((await lease('heartbeat', 'window-a-0001')).json(), { active: true });
  assert.deepEqual((await lease('heartbeat', 'window-b-0002')).json(), { active: false });
  assert.deepEqual((await lease('claim', 'window-b-0002')).json(), { active: true });
  assert.deepEqual((await lease('heartbeat', 'window-a-0001')).json(), { active: false });
  assert.deepEqual((await lease('heartbeat', 'window-b-0002')).json(), { active: true });
  assert.equal((await lease('release', 'window-a-0001')).statusCode, 200, '非当前窗口释放不影响租约');
  assert.deepEqual((await lease('heartbeat', 'window-b-0002')).json(), { active: true });
  assert.equal((await lease('release', 'window-b-0002')).statusCode, 200);
  assert.deepEqual((await lease('heartbeat', 'window-b-0002')).json(), { active: false });
  assert.equal((await app.inject({ method: 'POST', url: '/api/stage/claim', headers: admin, payload: { clientId: '' } })).statusCode, 400);

  // 配对讲台设备：可凭讲台会话认领与心跳；管理员在自己电脑打开讲台后，已配对设备立即失效。
  const pairing = (await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin })).json() as { code: string };
  const paired = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: pairing.code } });
  assert.equal(paired.statusCode, 200, paired.body);
  const pairToken = (paired.json() as { token: string }).token;
  const stageCookie = { cookie: `mylubaobao_stage=${pairToken}` };
  assert.deepEqual((await lease('claim', 'device-0001', stageCookie)).json(), { active: true });
  assert.deepEqual((await lease('heartbeat', 'device-0001', stageCookie)).json(), { active: true });
  assert.deepEqual((await lease('claim', 'admin-window-1')).json(), { active: true });
  assert.equal((await lease('heartbeat', 'device-0001', stageCookie)).statusCode, 401, '已配对设备被管理员进入讲台作废，心跳被拒并让出讲台');
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stageCookie })).statusCode, 401, '管理员进入讲台后配对设备授权失效');

  // 主讲人账号登录讲台：新登录让此前配对设备失效；主讲人窗口可认领租约，同一账号再登录把旧窗口挤下线。
  const speaker = await app.inject({ method: 'POST', url: '/api/staff-accounts', headers: admin, payload: {
    name: '主讲李老师', username: 'lease-speaker', password: 'speaker-pass-1', role: 'speaker',
  } });
  assert.equal(speaker.statusCode, 201, speaker.body);
  const pairing2 = (await app.inject({ method: 'POST', url: '/api/stage/pairing', headers: admin })).json() as { code: string };
  const paired2 = await app.inject({ method: 'POST', url: '/api/stage/pair', payload: { code: pairing2.code } });
  assert.equal(paired2.statusCode, 200, paired2.body);
  const stageCookie2 = { cookie: `mylubaobao_stage=${(paired2.json() as { token: string }).token}` };
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stageCookie2 })).statusCode, 200);
  const speakerLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'lease-speaker', password: 'speaker-pass-1' } });
  assert.equal(speakerLogin.statusCode, 200, speakerLogin.body);
  assert.equal((await app.inject({ url: '/api/meetings/current', headers: stageCookie2 })).statusCode, 401, '主讲人登录讲台让已配对设备失效');
  const speakerCookie = { cookie: `mylubaobao_staff=${/mylubaobao_staff=([A-Za-z0-9_-]+)/.exec(String(speakerLogin.headers['set-cookie']))?.[1]}` };
  assert.deepEqual((await lease('claim', 'speaker-window-1', speakerCookie)).json(), { active: true });
  assert.deepEqual((await lease('heartbeat', 'speaker-window-1', speakerCookie)).json(), { active: true });
  const speakerLogin2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'lease-speaker', password: 'speaker-pass-1' } });
  assert.equal(speakerLogin2.statusCode, 200, speakerLogin2.body);
  assert.equal((await lease('heartbeat', 'speaker-window-1', speakerCookie)).statusCode, 401, '同一主讲人再登录把旧窗口挤下线');
});
