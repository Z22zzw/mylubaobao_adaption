import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWordPreview } from './word-preview.ts';

test('Word preview fails closed when no converter is configured and rejects malformed Word before spawning', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'word-adapter-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'input.docx');
  await writeFile(input, 'not a Word document');
  const file = await open(input, 'r');
  t.after(() => file.close());
  const renderPdfPage = async () => { assert.fail('PDF rendering must not run'); };
  const offline = createWordPreview({ executable: undefined, renderPdfPage });
  t.after(() => offline.close());
  await assert.rejects(offline.render(file, 'docx', 1, new AbortController().signal), {
    statusCode: 503, code: 'WORD_PREVIEW_UNAVAILABLE',
  });
  const configured = createWordPreview({ executable: '/unavailable/LibreOffice.app/Contents/MacOS/soffice', renderPdfPage });
  t.after(() => configured.close());
  await assert.rejects(configured.render(file, 'docx', 1, new AbortController().signal), {
    statusCode: 422, code: 'WORD_PREVIEW_INVALID',
  });
});
