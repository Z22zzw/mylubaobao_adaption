import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createCloudStudentOcr } from './cloud-student-ocr.ts';
import { OcrImportError } from './ocr-adapter.ts';

// 1x1 透明 PNG，带完整 IEND 与 IHDR。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function mockAnswer(t: TestContext, content: string, ok = true) {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok,
    status: ok ? 200 : 500,
    json: async () => ({ choices: [{ message: { content } }] }),
  } as unknown as Response));
}

test('云端 OCR：从 JSON 代码块解析表格为 StudentImportSheet', async t => {
  mockAnswer(t, '```json\n{"status":"ok","tables":[[["姓名","学号"],["张三","2024001"]]]}\n```');
  const ocr = createCloudStudentOcr('test-key');
  const sheets = await ocr.recognize('roster.png', png);
  assert.equal(sheets.length, 1);
  assert.deepEqual(sheets[0].columns.map(column => column.id), ['c1', 'c2']);
  assert.deepEqual(sheets[0].rows.map(row => row.values), [['姓名', '学号'], ['张三', '2024001']]);
  await ocr.close();
});

test('云端 OCR：模型省略 status 时按 ok 处理', async t => {
  mockAnswer(t, '{"tables":[[["姓名"],["李四"]]]}');
  const ocr = createCloudStudentOcr('test-key');
  const sheets = await ocr.recognize('roster.png', png);
  assert.equal(sheets[0].rows.length, 2);
  await ocr.close();
});

test('云端 OCR：无表格返回 OCR_NO_TABLE', async t => {
  mockAnswer(t, '{"status":"noTable"}');
  const ocr = createCloudStudentOcr('test-key');
  await assert.rejects(() => ocr.recognize('roster.png', png), (error: unknown) =>
    error instanceof OcrImportError && error.code === 'OCR_NO_TABLE');
  await ocr.close();
});

test('云端 OCR：校验图片格式与大小', async () => {
  const ocr = createCloudStudentOcr('test-key');
  await assert.rejects(() => ocr.recognize('roster.gif', png), (error: unknown) =>
    error instanceof OcrImportError && error.code === 'OCR_INVALID_IMAGE');
  await assert.rejects(() => ocr.recognize('roster.png', Buffer.alloc(0)), (error: unknown) =>
    error instanceof OcrImportError && error.code === 'OCR_INVALID_IMAGE');
  await ocr.close();
});
