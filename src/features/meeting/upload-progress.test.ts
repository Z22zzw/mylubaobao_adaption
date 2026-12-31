import assert from 'node:assert/strict';
import { test } from 'node:test';
import { uploadLabel, uploadPercentOf } from './upload-progress.ts';

test('uploadPercentOf clamps to 0–99% and hides unknown totals', () => {
  assert.equal(uploadPercentOf(0, 100), 0);
  assert.equal(uploadPercentOf(42, 100), 0.42);
  // 100% 留给服务端合并与校验：界面不该停在 100% 却还没拿到资产。
  assert.equal(uploadPercentOf(100, 100), 0.99);
  assert.equal(uploadPercentOf(150, 100), 0.99);
  assert.equal(uploadPercentOf(-5, 100), 0);
  assert.equal(uploadPercentOf(10, 0), null);
  assert.equal(uploadPercentOf(10, Number.NaN), null);
});

test('uploadLabel keeps the fallback text until a percentage exists', () => {
  assert.equal(uploadLabel(null, '正在保存文件…'), '正在保存文件…');
  assert.equal(uploadLabel(undefined, '添加课件'), '添加课件');
  assert.equal(uploadLabel(0, '正在保存文件…'), '正在上传 0%');
  assert.equal(uploadLabel(0.425, '正在保存文件…'), '正在上传 43%');
  assert.equal(uploadLabel(0.99, '正在保存文件…'), '正在上传 99%');
});
