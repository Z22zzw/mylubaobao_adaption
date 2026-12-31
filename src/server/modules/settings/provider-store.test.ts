import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ProviderFields, ProviderModelRequest, ProviderSaveRequest } from '../../../contracts/model-configuration.ts';
import { parseProviderModelRequest, resolveProviderCredential } from './provider-input.ts';
import { createProviderStore } from './provider-store.ts';

const id = '359fe8ba-6d9f-464e-bcf9-861a5f18f291';
const credentialRef = 'MYLUBAOBAO_MODEL_KEY_PROVIDER_STORE_TEST';
const defaults: ProviderFields = {
  name: '本机模型',
  protocol: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:11434/v1/',
  modelId: 'example:latest',
  credentialRef: null,
  capabilities: ['chat'],
};

function save(configuration: Partial<ProviderFields> = {}, expectedRevision: number | null = null): ProviderSaveRequest {
  return { expectedRevision, configuration: { ...defaults, ...configuration } };
}

function openStore(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return createProviderStore(db);
}

test('configuration persists after reopening SQLite and contains only a credential reference', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mylubaobao-provider-test-'));
  const path = join(directory, 'store.sqlite');
  const secret = 'disposable-b5-provider-fixture-key';
  const previous = process.env[credentialRef];
  t.after(() => {
    if (previous === undefined) delete process.env[credentialRef];
    else process.env[credentialRef] = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  process.env[credentialRef] = secret;

  const firstDb = new DatabaseSync(path);
  try {
    const first = createProviderStore(firstDb);
    assert.deepEqual(first.list(), { status: 'unconfigured', providers: [] });
    const saved = first.save(id, save({ name: ' 本机模型 ', credentialRef }));
    assert.deepEqual(saved, {
      ...defaults, id, baseUrl: 'http://127.0.0.1:11434/v1',
      credentialRef, credentialStatus: 'available', revision: 1,
    });
    assert.ok(!JSON.stringify(saved).includes(secret));
  } finally {
    firstDb.close();
  }
  assert.ok(!readFileSync(path).includes(Buffer.from(secret)));

  delete process.env[credentialRef];
  const secondDb = new DatabaseSync(path);
  try {
    const reopened = createProviderStore(secondDb);
    assert.deepEqual(reopened.list(), {
      status: 'configured',
      providers: [{
        ...defaults, id, baseUrl: 'http://127.0.0.1:11434/v1',
        credentialRef, credentialStatus: 'missing', revision: 1,
      }],
    });
  } finally {
    secondDb.close();
  }
});

test('identical saves are safe to retry and conflicting edits do not overwrite a newer version', (t) => {
  const store = openStore(t);
  const created = store.save(id, save({ capabilities: ['vision', 'chat', 'vision'] }));
  assert.deepEqual(created.capabilities, ['chat', 'vision']);
  assert.deepEqual(store.save(id, save({ capabilities: ['chat', 'vision'] })), created);
  const updated = store.save(id, save({ modelId: 'manual-id' }, 1));
  assert.equal(updated.revision, 2);
  assert.equal(updated.modelId, 'manual-id');
  assert.deepEqual(store.save(id, save({ modelId: 'manual-id' }, 1)), updated);
  assert.throws(() => store.save(id, save({ modelId: 'stale' }, 1)), { statusCode: 409, code: 'REVISION_CONFLICT' });
  assert.throws(() => store.save(id, save()), { statusCode: 409, code: 'REVISION_CONFLICT' });
  assert.deepEqual(store.list().providers, [updated]);
});

test('input rejects embedded credentials, ambiguous URLs, raw keys, and unsupported capabilities', (t) => {
  const store = openStore(t);
  for (const baseUrl of [
    'http://192.0.2.2/v1', 'http://127.1:11434/v1', 'https://2130706433/v1',
    'https://%31%32%37.0.0.1/v1', 'https://user:pass@example.invalid/v1',
    'https://@example.invalid/v1', 'https://example.invalid/v1?', 'https://example.invalid/v1#',
    'http://127.0.0.1/v1\\models', 'http://127.0.0.1/v1\nmodels', 'ftp://127.0.0.1/v1',
    'http:///127.0.0.1/v1', 'https://example.invalid/' + 'a'.repeat(2_050),
  ]) {
    assert.throws(() => store.save(id, save({ baseUrl })), { statusCode: 400 });
  }
  assert.throws(() => store.save(id, save({ credentialRef: 'PATH' })), { statusCode: 400 });
  assert.throws(() => store.save(id, { ...save(), configuration: { ...defaults, apiKey: 'fixture-secret' } }), { statusCode: 400 });
  assert.throws(() => store.save(id, {
    ...save(), configuration: { ...defaults, capabilities: ['unknown'] },
  }), { statusCode: 400 });
  assert.throws(() => store.save(id, save({ modelId: 'model\tname' })), { statusCode: 400 });
  assert.equal(resolveProviderCredential('PATH'), undefined);
  assert.deepEqual(store.list().providers, []);
});

test('local endpoints and HTTPS configurations have canonical paths without touching the network', () => {
  const input: ProviderModelRequest = {
    protocol: 'openai-compatible', baseUrl: 'http://LOCALHOST:11434/v1///', credentialRef: null,
  };
  assert.equal(parseProviderModelRequest(input).baseUrl, 'http://localhost:11434/v1');
  assert.equal(parseProviderModelRequest({ ...input, baseUrl: 'http://[::1]:11434/v1/' }).baseUrl, 'http://[::1]:11434/v1');
  assert.equal(parseProviderModelRequest({ ...input, baseUrl: 'https://example.invalid/openai/' }).baseUrl, 'https://example.invalid/openai');
  assert.throws(() => parseProviderModelRequest({ ...input, apiKey: 'fixture-secret' }), { statusCode: 400 });
});
