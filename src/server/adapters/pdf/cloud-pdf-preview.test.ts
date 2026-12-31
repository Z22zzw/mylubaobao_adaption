import assert from 'node:assert/strict';
import { open, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCloudPdfPreview } from './cloud-pdf-preview.ts';
import { PdfPreviewError } from './pdf-preview.ts';

function makePdf(pages: string[]): Buffer {
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Kids[${pages.map((_, i) => `${i + 3} 0 R`).join(' ')}]/Count ${pages.length}>>`,
    ...pages.map((_, i) => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Resources<</Font<</F1 ${pages.length + 3} 0 R>>>>/Contents ${pages.length + 4 + i} 0 R>>`),
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...pages.map(text => `<</Length ${Buffer.byteLength(text)}>>stream\n${text}\nendstream`),
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(out));
    out += `${index + 1} 0 obj${object}endobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach(offset => { out += `${String(offset).padStart(10, '0')} 00000 n \n`; });
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}

test('云端 PDF 渲染：页数、PNG 结构、多页与重复渲染一致', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-cloud-pdf-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'test.pdf');
  await writeFile(file, makePdf([
    'BT /F1 20 Tf 20 350 Td (Page One) Tj ET',
    'BT /F1 20 Tf 20 350 Td (Page Two) Tj ET',
  ]));
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const preview = createCloudPdfPreview();
  const signal = new AbortController().signal;

  const first = await preview.render(handle, 1, signal);
  assert.equal(first.pageCount, 2);
  assert.equal(first.png.subarray(1, 4).toString(), 'PNG');
  assert.ok(first.png.length > 100);

  const second = await preview.render(handle, 2, signal);
  assert.equal(second.pageCount, 2);
  assert.equal(second.png.subarray(1, 4).toString(), 'PNG');
  assert.ok(second.png.length > 100);

  const again = await preview.render(handle, 1, signal);
  assert.equal(again.png.length, first.png.length, '重复渲染同一页结果稳定');
});

test('云端 PDF 渲染：非法页码被拒绝', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-cloud-pdf-'));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, 'test.pdf');
  await writeFile(file, makePdf(['BT /F1 20 Tf 20 350 Td (Only) Tj ET']));
  const handle = await open(file, 'r');
  t.after(() => handle.close());
  const preview = createCloudPdfPreview();
  const signal = new AbortController().signal;
  await assert.rejects(() => preview.render(handle, 0, signal), (error: unknown) =>
    error instanceof PdfPreviewError && error.code === 'INVALID_PAGE');
  await assert.rejects(() => preview.render(handle, 2, signal), (error: unknown) =>
    error instanceof PdfPreviewError && error.code === 'PDF_PREVIEW_FAILED');
});
