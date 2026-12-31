import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { open, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCloudWordPreview } from './cloud-word-preview.ts';
import { WordPreviewError } from './word-preview.ts';

function zip(parts: Record<string, string>): Buffer {
  const entries = Object.entries(parts);
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const path = Buffer.from(name);
    const body = Buffer.from(content);
    const compressed = deflateRawSync(body);
    const checksum = crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(path.length, 26);
    locals.push(local, path, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, path);
    offset += local.length + path.length + compressed.length;
  }
  const directorySize = directory.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

function docx(paragraphs: string[]): Buffer {
  const body = paragraphs.map(text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('');
  return zip({
    '[Content_Types].xml': '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

test('云端 Word 渲染：提取文本、分页、PNG 有效', async t => {
  // 生成足够多的段落触发多页（每页约 23 行）
  const paragraphs = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：这是一条课堂讲义内容。`);
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-cloud-word-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'test.docx');
  await writeFile(file, docx(paragraphs));
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const preview = createCloudWordPreview();
  const signal = new AbortController().signal;

  const first = await preview.render(handle, 'docx', 1, signal);
  assert.equal(first.png.subarray(1, 4).toString(), 'PNG');
  assert.ok(first.png.length > 100);
  assert.ok(first.pageCount >= 2, '多段内容应分页');
});

test('云端 Word 渲染：页码越界与旧格式被拒绝', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-cloud-word-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'test.docx');
  await writeFile(file, docx(['只有一段']));
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const preview = createCloudWordPreview();
  const signal = new AbortController().signal;
  await assert.rejects(() => preview.render(handle, 'docx', 99, signal), (error: unknown) =>
    error instanceof WordPreviewError && error.code === 'WORD_PREVIEW_PAGE_NOT_FOUND');
  await assert.rejects(() => preview.render(handle, 'doc', 1, signal), (error: unknown) =>
    error instanceof WordPreviewError && error.code === 'WORD_PREVIEW_DOC_UNSUPPORTED');
});
