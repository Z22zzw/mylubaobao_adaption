import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveCloudRuntime } from './cloud-runtime.ts';

test('cloud runtime restores mode and credentials after a PORT-only process restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = resolveCloudRuntime(directory, 4398, {
    PORT: '4398', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_ACCESS_PASSWORD: 'test-password',
    MYLUBAOBAO_ALLOWED_HOST: 'meeting.example.com', MYLUBAOBAO_QWEN_API_KEY: 'sk-test.SYNTHETIC.runtime',
    MYLUBAOBAO_QWEN_STREAMING_ASR_KEY: 'sk-test.SYNTHETIC.streaming',
  });
  assert.equal(initial.cloudMode, true);
  assert.equal(initial.restored, false);
  assert.equal(statSync(join(directory, 'secrets', 'cloud-runtime.json')).mode & 0o777, 0o600);

  const restarted = resolveCloudRuntime(directory, 4398, { PORT: '4398' });
  assert.deepEqual(restarted, {
    cloudMode: true, publicAccess: false, accessPassword: 'test-password', allowedHost: 'meeting.example.com',
    qianwenApiKey: 'sk-test.SYNTHETIC.runtime', streamingCaptionApiKey: 'sk-test.SYNTHETIC.streaming', restored: true,
  });
});

test('完全公开云端模式无需口令，且重启后仍保持公开', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-public-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = resolveCloudRuntime(directory, 3000, {
    PORT: '3000', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_PUBLIC_ACCESS: '1',
    MYLUBAOBAO_ALLOWED_HOST: 'meeting.example.com', MYLUBAOBAO_QWEN_API_KEY: 'sk-test.SYNTHETIC.public',
  });
  assert.equal(initial.cloudMode, true);
  assert.equal(initial.publicAccess, true);
  assert.equal(initial.accessPassword, undefined);

  const restarted = resolveCloudRuntime(directory, 3000, { PORT: '3000' });
  assert.equal(restarted.cloudMode, true);
  assert.equal(restarted.publicAccess, true, '平台重启后必须保持完全公开');
  assert.equal(restarted.qianwenApiKey, 'sk-test.SYNTHETIC.public');
});

test('cloud runtime never changes local, explicit-local, or another-port startup', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-local-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  resolveCloudRuntime(directory, 4398, {
    PORT: '4398', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_ACCESS_PASSWORD: 'test-password',
  });
  for (const [port, environment] of [
    [4399, { PORT: '4399' }],
    [4398, { PORT: '4398', MYLUBAOBAO_DEPLOY_MODE: 'local' }],
  ] as const) {
    const runtime = resolveCloudRuntime(directory, port, environment);
    assert.equal(runtime.cloudMode, false);
    assert.equal(runtime.restored, false);
    assert.equal(runtime.accessPassword, undefined);
  }
  assert.equal(resolveCloudRuntime(directory, 4174, {}).cloudMode, false);
});

test('explicit cloud startup no longer requires an access password (admin password is set on first visit)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-password-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const runtime = resolveCloudRuntime(directory, 3000, { PORT: '3000', MYLUBAOBAO_DEPLOY_MODE: 'cloud' });
  assert.equal(runtime.cloudMode, true);
  assert.equal(runtime.publicAccess, false);
  assert.equal(runtime.accessPassword, undefined);
});

test('不带公开标记的重新发布会关闭旧的完全公开，并保留已有千问 Key', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-redeploy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  resolveCloudRuntime(directory, 45997, {
    PORT: '45997', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_PUBLIC_ACCESS: '1',
    MYLUBAOBAO_ALLOWED_HOST: 'old.example.com', MYLUBAOBAO_QWEN_API_KEY: 'sk-test.SYNTHETIC.kept',
  });
  // 新端口重新发布：只传模式、域名与访问口令，不传 PUBLIC_ACCESS 与千问 Key。
  const redeployed = resolveCloudRuntime(directory, 3000, {
    PORT: '3000', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_ACCESS_PASSWORD: 'new-password',
    MYLUBAOBAO_ALLOWED_HOST: 'meeting.example.com',
  });
  assert.equal(redeployed.cloudMode, true);
  assert.equal(redeployed.publicAccess, false, '不注入 PUBLIC_ACCESS 时必须关闭旧的完全公开');
  assert.equal(redeployed.accessPassword, 'new-password');
  assert.equal(redeployed.qianwenApiKey, 'sk-test.SYNTHETIC.kept', '重新发布未传 Key 时保留同沙箱已有 Key');
  assert.equal(redeployed.allowedHost, 'meeting.example.com');

  const restarted = resolveCloudRuntime(directory, 3000, { PORT: '3000' });
  assert.equal(restarted.publicAccess, false);
  assert.equal(restarted.accessPassword, 'new-password');
  assert.equal(restarted.qianwenApiKey, 'sk-test.SYNTHETIC.kept');
});

test('重新发布漏传口令时沿用已有口令，不会退回完全公开', t => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-cloud-runtime-keep-password-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  resolveCloudRuntime(directory, 3000, {
    PORT: '3000', MYLUBAOBAO_DEPLOY_MODE: 'cloud', MYLUBAOBAO_ACCESS_PASSWORD: 'first-password',
  });
  const redeployed = resolveCloudRuntime(directory, 3000, {
    PORT: '3000', MYLUBAOBAO_DEPLOY_MODE: 'cloud',
  });
  assert.equal(redeployed.publicAccess, false);
  assert.equal(redeployed.accessPassword, 'first-password');
});
