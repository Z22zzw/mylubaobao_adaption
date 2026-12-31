import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyDefaultLayout, applyLayoutTemplate, applyScheme, applySchemeChoice, schemeChoiceOf, unifyLayoutText,
} from './layout-tools.ts';
import type { CanvasLayout, LayoutModuleId, LayoutNode, Surface } from '../../contracts/layout.ts';

function node(id: LayoutModuleId, enabled = true): LayoutNode {
  return {
    id, enabled,
    rect: { x: 10, y: 10, width: 120, height: 80 },
    text: '',
    style: { family: 'serif', size: 26, color: '#223344', bold: false, shadow: true, underline: true, spacing: 3 },
    options: {},
  };
}

function board(nodes: LayoutNode[], surface: Surface = 'display'): CanvasLayout {
  return {
    width: surface === 'display' ? 1920 : 1080,
    height: surface === 'display' ? 1080 : 1920,
    sizeMode: 'preset',
    background: { color: '#ffffff', assetId: null },
    nodes,
    courseQueue: [],
    activeCourseId: null,
    decorations: { frames: false, radius: 0, dividers: { enabled: false, color: '#dddddd', width: 1, style: 'solid' } },
    template: null,
  };
}

test('display templates give the course different prominence and keep disabled modules at their previous location', () => {
  const input = board([node('title'), node('course'), node('clock'), node('captions', false)]);
  const content = applyLayoutTemplate(input, 'display', 'content');
  const interaction = applyLayoutTemplate(input, 'display', 'interaction');
  assert.equal(content.template, 'content');
  assert.equal(interaction.template, 'interaction');
  assert.ok(content.nodes[1].rect.width > interaction.nodes[1].rect.width);
  assert.deepEqual(content.nodes[3], input.nodes[3]);
  assert.equal(input.nodes[1].rect.x, 10);
});

test('phone templates reserve a sidebar lane and keep the input below the content', () => {
  const input = board(
    [node('title'), node('course'), node('clock'), node('captions'), node('danmaku'), node('mobile-input'), node('mobile-sidebar')],
    'mobile',
  );
  const output = applyLayoutTemplate(input, 'mobile', 'balanced');
  const [title, course, clock, captions, danmaku, editor, sidebar] = output.nodes.map(({ rect }) => rect);
  assert.ok(sidebar.x + sidebar.width < course.x);
  assert.ok(title.y + title.height < course.y);
  assert.ok(course.y + course.height < clock.y);
  assert.ok(captions.y + captions.height < danmaku.y);
  assert.ok(danmaku.y + danmaku.height < editor.y);
  for (const { rect } of output.nodes) {
    assert.ok(rect.x >= 0 && rect.y >= 0);
    assert.ok(rect.x + rect.width <= output.width && rect.y + rect.height <= output.height);
  }
});

test('standard scheme builds a course-focused card layout with frames, dividers and enabled info modules', () => {
  const input = board([node('title'), node('course'), node('clock'), node('qr'), node('questions'),
    node('minutes'), node('captions'), node('danmaku', false)]);
  const output = applyScheme(input, 'display', 'standard');
  assert.equal(output.scheme, 'standard');
  assert.equal(output.decorations.frames, true);
  assert.equal(output.decorations.dividers.enabled, true);
  const byId = new Map(output.nodes.map(n => [n.id, n]));
  const course = byId.get('course')!.rect;
  const clock = byId.get('clock')!.rect;
  const minutes = byId.get('minutes')!.rect;
  assert.ok(course.width > clock.width, '课件是左侧大区');
  assert.ok(clock.x > course.x, '信息列在课件右侧');
  assert.ok(minutes.height > clock.height * 3, '标题/倒计时/高频问题/纪要共用一张整卡');
  assert.equal(byId.get('minutes')!.options.composite, true);
  assert.equal(byId.get('title')!.enabled, true, '子模块开关仍控制整卡分区');
  assert.equal(byId.get('clock')!.enabled, true);
  assert.equal(byId.get('questions')!.enabled, true);
  assert.equal(byId.get('danmaku')!.enabled, false);
  assert.equal(byId.get('captions')!.enabled, false, '实时字幕已下线，方案不再启用');
  for (const { rect } of output.nodes) {
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= output.width && rect.y + rect.height <= output.height);
  }
});

test('speech scheme puts captions on top, QR top-right, course left and the real-time card right', () => {
  const input = board([node('title'), node('course'), node('clock'), node('qr'), node('questions'),
    node('minutes'), node('captions'), node('danmaku', false)]);
  const output = applyScheme(input, 'display', 'speech');
  assert.equal(output.scheme, 'speech');
  const byId = new Map(output.nodes.map(n => [n.id, n]));
  const captions = byId.get('captions')!.rect;
  const qr = byId.get('qr')!.rect;
  const course = byId.get('course')!.rect;
  const minutes = byId.get('minutes')!.rect;
  assert.ok(captions.y < course.y, '字幕置顶');
  assert.ok(qr.y < course.y && qr.x > captions.x, '二维码在右上');
  assert.ok(course.x < minutes.x && course.width > minutes.width, '课件居左大区、整卡在右');
  assert.equal(byId.get('minutes')!.options.composite, true, '右侧实时模块走整卡');
  assert.equal(byId.get('captions')!.enabled, false, '实时字幕已下线，演讲方案也不再启用');
  for (const { rect } of output.nodes) {
    assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= output.width && rect.y + rect.height <= output.height);
  }
});

test('leaving the standard card restores the minutes node to its own section', () => {
  const input = board([node('title'), node('course'), node('clock'), node('questions'), node('minutes'), node('captions')]);
  const standard = applyScheme(input, 'display', 'standard');
  const custom = applyScheme(standard, 'display', 'custom');
  const card = standard.nodes.find(entry => entry.id === 'minutes')!;
  const section = custom.nodes.find(entry => entry.id === 'minutes')!;
  assert.equal(card.options.composite, true);
  assert.equal(section.options.composite, false);
  assert.ok(section.rect.height < card.rect.height);
});

test('custom scheme keeps the current layout and only flips the scheme marker', () => {
  const input = board([node('title'), node('course')]);
  const output = applyScheme(input, 'display', 'custom');
  assert.equal(output.scheme, 'custom');
  assert.deepEqual(output.nodes, input.nodes);
  assert.deepEqual(output.decorations, input.decorations);
});

test('unifying typography keeps title and caption proportions and preserves other styles', () => {
  const input = board([node('title'), node('course'), node('captions'), node('minutes')]);
  const style = { size: 36, weight: 700, color: '#1d2129' };
  const output = unifyLayoutText(input, style);
  const [title, course, captions, minutes] = output.nodes;
  assert.equal(title.style.size, 64);
  assert.equal(captions.style.size, 44);
  assert.equal(minutes.style.size, 36);
  assert.deepEqual(course, input.nodes[1]);
  assert.deepEqual(minutes.style, { ...input.nodes[3].style, ...style, bold: true });
  assert.deepEqual(unifyLayoutText(output, style), output);
  // 旧参数（bold）仍可用，按 500 / 700 折算字重。
  const legacy = unifyLayoutText(input, { size: 28, bold: true, color: '#50654a' });
  assert.equal(legacy.nodes[3].style.weight, 700);
  assert.equal(legacy.nodes[3].style.bold, true);
  assert.equal(legacy.nodes[0].style.size, 50);
});


test('schemeChoiceOf 将自定义 + 内容优先模板识别为默认布局，其余按原方案', () => {
  const input = board([node('title'), node('course')]);
  assert.equal(schemeChoiceOf(applyScheme(input, 'display', 'standard')), 'standard');
  assert.equal(schemeChoiceOf(applyScheme(input, 'display', 'speech')), 'speech');
  assert.equal(schemeChoiceOf(applyLayoutTemplate({ ...input, scheme: 'custom' }, 'display', 'content')), 'default');
  assert.equal(schemeChoiceOf(applyLayoutTemplate({ ...input, scheme: 'custom' }, 'display', 'interaction')), 'custom');
  assert.equal(schemeChoiceOf({ ...input, scheme: 'custom', template: null }), 'custom');
});

test('applySchemeChoice 默认布局 = 固定网格（自定义方案 + template=content）', () => {
  const input = board([node('title'), node('course'), node('clock'), node('minutes')]);
  const custom = applySchemeChoice(input, 'display', 'custom');
  const def = applySchemeChoice(custom, 'display', 'default');
  assert.equal(def.scheme, 'custom');
  assert.equal(def.template, 'content');
  assert.equal(schemeChoiceOf(def), 'default');
  assert.deepEqual(def.nodes, applyDefaultLayout(custom, 'display').nodes);
  assert.deepEqual(def.nodes.find(entry => entry.id === 'course')!.rect, { x: 24, y: 152, width: 1280, height: 720 });

  const back = applySchemeChoice(def, 'display', 'custom');
  assert.equal(back.scheme, 'custom');
  assert.equal(back.template, null, '切到自定义后清掉内容优先模板标记');
  assert.equal(schemeChoiceOf(back), 'custom');
  assert.deepEqual(back.nodes, def.nodes, '切回自定义保留当前排版，不丢用户调好的位置');
});

test('默认布局网格：统一外边距与间距、课件 16:9、二维码 1:1、模块无重叠', () => {
  const ids: LayoutModuleId[] = ['title', 'course', 'clock', 'qr', 'questions', 'minutes', 'presence', 'data', 'captions', 'danmaku'];
  const def = applyDefaultLayout(board(ids.map(id => node(id))), 'display');
  const entry = (id: LayoutModuleId) => def.nodes.find(item => item.id === id)!;
  assert.equal(entry('course').enabled, true);
  assert.equal(entry('presence').enabled, true);
  assert.equal(entry('data').enabled, false);
  assert.equal(entry('captions').enabled, false);
  assert.equal(entry('danmaku').enabled, false);

  // 统一外边距 24
  assert.equal(entry('title').rect.x, 24);
  assert.equal(entry('course').rect.x, 24);
  assert.equal(entry('title').rect.y, 24);
  assert.equal(entry('qr').rect.x + entry('qr').rect.width, 1920 - 24);
  assert.equal(entry('questions').rect.y + entry('questions').rect.height, 1080 - 24);
  assert.equal(entry('presence').rect.y + entry('presence').rect.height, 1080 - 24);

  // 统一行间距 16、列间距 20
  assert.equal(entry('course').rect.y - (entry('title').rect.y + entry('title').rect.height), 16);
  assert.equal(entry('minutes').rect.y - (entry('course').rect.y + entry('course').rect.height), 16);
  assert.equal(entry('clock').rect.x - (entry('title').rect.x + entry('title').rect.width), 20);
  assert.equal(entry('qr').rect.x - (entry('clock').rect.x + entry('clock').rect.width), 20);
  assert.equal(entry('questions').rect.x - (entry('course').rect.x + entry('course').rect.width), 20);
  assert.equal(entry('minutes').rect.x - (entry('presence').rect.x + entry('presence').rect.width), 20);

  // 媒体比例严格贴合选框
  assert.equal(entry('course').rect.width * 9, entry('course').rect.height * 16);
  assert.equal(entry('qr').rect.width, entry('qr').rect.height);

  // 任意两个启用模块不重叠
  const active = def.nodes.filter(item => item.enabled);
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i].rect;
      const b = active[j].rect;
      assert.ok(
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y,
        `${active[i].id} 与 ${active[j].id} 不应重叠`,
      );
    }
  }
});

test('applySchemeChoice 整卡方案与默认布局互切时正确退出/进入整卡', () => {
  const input = board([node('title'), node('course'), node('clock'), node('qr'), node('questions'), node('minutes')]);
  const standard = applySchemeChoice(input, 'display', 'standard');
  assert.equal(standard.scheme, 'standard');
  assert.equal(standard.template, null);

  const def = applySchemeChoice(standard, 'display', 'default');
  assert.equal(def.scheme, 'custom');
  assert.equal(def.template, 'content');
  const minutes = def.nodes.find(entry => entry.id === 'minutes')!;
  assert.equal(minutes.options.composite, false, '退出整卡后清理 composite 标记');
  assert.ok(minutes.rect.height < standard.nodes.find(entry => entry.id === 'minutes')!.rect.height);

  const speech = applySchemeChoice(def, 'display', 'speech');
  assert.equal(speech.scheme, 'speech');
  assert.equal(speech.template, null);
  assert.equal(speech.nodes.find(entry => entry.id === 'minutes')!.options.composite, true);
});

test('画布属性放映方案只展示已保存布局与新建布局，支持保存/套用/删除，背景颜色条占满剩余宽度', () => {
  const inspector = readFileSync(new URL('./layout-inspector.tsx', import.meta.url), 'utf8');
  const schemeArea = inspector.slice(inspector.indexOf('export type SavedSchemeChoice'));
  assert.doesNotMatch(schemeArea, /默认布局|自定义|讲课|演讲|互动优先|均衡排列|排版模板/, '系统方案与旧模板卡片已全部移除');
  assert.match(inspector, /savedSchemes\.map\(item =>/, '已保存方案渲染为卡片');
  assert.match(inspector, /onDeleteScheme\(item\.id\)/, '已保存方案带删除入口');
  assert.match(inspector, /layout-choice-new[\s\S]*?新建布局/, '方案卡片末尾提供新建布局按钮');
  assert.match(inspector, /maxSavedSchemes = 12/, '与服务端方案数量上限一致');
  assert.match(inspector, /aria-pressed=\{activeSaved\?\.id === item\.id\}/, '仅命中已保存方案时高亮');
  const api = readFileSync(new URL('./meeting-api.ts', import.meta.url), 'utf8');
  assert.match(api, /layoutSchemesApi = \{[\s\S]*?list:[\s\S]*?create:[\s\S]*?remove:/, '前端提供方案库读写封装');
  const admin = readFileSync(new URL('../admin/admin-page.tsx', import.meta.url), 'utf8');
  assert.match(admin, /savedSchemes=\{savedSchemes\} onSaveScheme=\{saveScheme\} onDeleteScheme=\{deleteScheme\}/, '控台接线方案库');
  assert.match(inspector, /className="layout-color-hex"/, '色号框独立定宽');
  const css = readFileSync(new URL('./layout-inspector.css', import.meta.url), 'utf8');
  assert.match(css, /\.layout-color-row \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\) auto;/,
    '颜色条占满剩余、色号框自适应短宽');
  assert.match(css, /\.layout-controls \.layout-color-hex \{[\s\S]*?width: 6\.25rem;/, '色号框收窄');
});
