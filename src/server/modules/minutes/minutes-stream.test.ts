import assert from 'node:assert/strict';
import test from 'node:test';
import { partialStreamFields } from './minutes-live.ts';

test('未闭合行按 token 片段提取正在输出的字段文本', () => {
  assert.deepEqual(partialStreamFields('{"title":"仿生设'), {
    title: '仿生设', active: { field: 'title' },
  });
  // 上一整行已消费，只看最后一个未完成行。
  assert.deepEqual(partialStreamFields('{"title":"旧标题"}\n{"conclusion":"第一句，'), {
    conclusion: '第一句，', active: { field: 'conclusion' },
  });
  // 转义字符与半截转义不显示反斜杠。
  assert.deepEqual(partialStreamFields('{"conclusion":"三分之\\u4e'), {
    conclusion: '三分之', active: { field: 'conclusion' },
  });
  assert.deepEqual(partialStreamFields('{"point":"结果\\n是1/3","at":"02:1'), {
    points: ['结果\n是1/3'], active: { field: 'point' },
  });
  assert.equal(partialStreamFields(''), null);
  assert.equal(partialStreamFields('{"done":true}'), null);
});
