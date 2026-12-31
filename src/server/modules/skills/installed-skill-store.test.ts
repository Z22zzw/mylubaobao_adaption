import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerInstalledSkillRoutes } from './installed-skill-routes.ts';
import { createInstalledSkillStore } from './installed-skill-store.ts';

test('existing installs migrate as enabled, and each switch governs its next runtime catalog', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE installed_agent_skills (
      id TEXT PRIMARY KEY NOT NULL, description TEXT NOT NULL, instructions TEXT NOT NULL,
      allowed_tools TEXT NOT NULL, installed_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO installed_agent_skills VALUES ('legacy-skill', '已安装的技能', '旧版正文', '[]', 1);
  `);
  const parse = () => ({ name: 'another-skill', description: '通用文本技能' });
  const store = createInstalledSkillStore(db, parse);
  assert.equal(store.meetingQueryEnabled(), true);
  assert.equal(store.list()[0].enabled, true);
  assert.deepEqual(store.forHarness().map(({ id }) => id), ['legacy-skill']);

  store.setEnabled('legacy-skill', false);
  store.setMeetingQueryEnabled(false);
  assert.deepEqual(store.forHarness(), []);
  assert.equal(store.list()[0].enabled, false);
  const fresh = createInstalledSkillStore(db, parse);
  assert.equal(fresh.meetingQueryEnabled(), false);
  assert.deepEqual(fresh.forHarness(), []);

  fresh.setEnabled('legacy-skill', true);
  assert.deepEqual(fresh.forHarness().map(({ id }) => id), ['legacy-skill']);
  assert.equal(fresh.meetingQueryEnabled(), false);
  assert.throws(() => fresh.setEnabled('missing', true), { statusCode: 404, code: 'SKILL_NOT_INSTALLED' });
});

test('installing, enabling, and revoking archive access changes the runtime catalog', async t => {
  const db = new DatabaseSync(':memory:');
  const store = createInstalledSkillStore(db, () => ({
    name: 'meeting-actions',
    description: '提取会议待办。',
    'allowed-tools': 'read_latest_meeting_materials',
  }));
  const app = Fastify();
  t.after(async () => { await app.close(); db.close(); });
  registerInstalledSkillRoutes(app, store);

  const path = '/api/skills/installed';
  const installed = await app.inject({
    method: 'POST', url: path,
    payload: { content: '---\nname: meeting-actions\n---\n从会议资料提取待办。' },
  });
  assert.equal(installed.statusCode, 201);
  assert.equal(installed.json().skill.enabled, false);
  assert.deepEqual(store.forHarness(), []);

  const url = `${path}/meeting-actions`;
  const enable = await app.inject({ method: 'PATCH', url, payload: { enabled: true } });
  assert.equal(enable.statusCode, 409);
  assert.equal(enable.json().code, 'ARCHIVE_CLOUD_CONSENT_REQUIRED');
  assert.deepEqual(store.forHarness(), []);

  const approved = await app.inject({ method: 'PATCH', url, payload: { enabled: true, allowArchiveCloud: true } });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().skill.enabled, true);
  assert.deepEqual(store.forHarness().map(({ id }) => id), ['meeting-actions']);

  const disabled = await app.inject({ method: 'PATCH', url, payload: { enabled: false } });
  assert.equal(disabled.statusCode, 200);
  assert.deepEqual(store.forHarness(), []);
  assert.equal((await app.inject({ method: 'PATCH', url, payload: { enabled: true } })).statusCode, 409);

  assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 200);
  assert.deepEqual((await app.inject({ method: 'GET', url: path })).json().skills, []);
});
