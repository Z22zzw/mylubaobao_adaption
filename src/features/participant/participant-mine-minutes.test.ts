import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const html = readFileSync(new URL('./participant.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('./participant.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('./participant.css', import.meta.url), 'utf8');
const lan = readFileSync(new URL('../../server/modules/interactions/lan-interaction.ts', import.meta.url), 'utf8');
const cloud = readFileSync(new URL('../../server/modules/interactions/cloud-public-interaction.ts', import.meta.url), 'utf8');

test('手机「我的」收纳：我的提问与随堂心得按服务端分类列出，空态有说明', () => {
  assert.match(html, /id="mine-messages"/, '我的页必须有我的发言收纳区块');
  assert.match(html, /id="mine-messages-list"/, '我的发言列表容器必须存在');
  assert.match(html, /id="mine-messages-empty"/, '我的发言空态提示必须存在');
  assert.match(js, /function renderMineMessages\(\)/, '必须由脚本渲染我的发言收纳');
  assert.match(js, /myMessages = Array\.isArray\(result\.myMessages\) \? result\.myMessages : \[\]/, '必须读取服务端下发的 myMessages');
  assert.match(js, /entry\.kind === 'question' \? '提问' : '随堂心得'/, '按服务端分类标注提问/随堂心得');
  assert.match(js, /renderMineEntries\(\)[\s\S]{0,900}renderMineMessages\(\);/, '刷新我的页时必须同步重绘我的发言');
  assert.match(css, /\.mine-message-tag\[data-kind='reflection'\]/, '随堂心得标签必须有独立样式');
});

test('手机纪要与大屏同源：两个参与入口都下发阶段纪要，手机端按阶段渲染', () => {
  for (const route of [lan, cloud]) {
    assert.match(route, /const \{ text, updatedAt, revision, summary, phases \} = version;/, '手机纪要接口必须读取 phases');
    assert.match(route, /\.\.\.\(phases\?\.length \? \{ phases \} : \{\}\)/, '手机纪要接口必须下发阶段纪要');
  }
  assert.match(js, /const phases = Array\.isArray\(version\.phases\) \? version\.phases : \[\]/, '手机端必须读取 version.phases');
  assert.match(js, /minutesSummary\.replaceChildren\(buildPhasesFragment\(phases\)\)/, '手机端无成文总结时按阶段渲染纪要');
});
