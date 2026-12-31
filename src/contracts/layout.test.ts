import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampRect, defaultLayout, ensureLayoutNodes, isCanvasLayout, isForcedLiveText, isRetiredDisplayModule, moduleLabels, resizeCanvas,
  upgradeLegacyTypography,
} from './layout.ts';

test('default layouts contain independent valid nodes and no sample data', () => {
  const display = defaultLayout('display');
  const mobile = defaultLayout('mobile');
  assert.equal(isCanvasLayout(display, 'display'), true);
  assert.equal(isCanvasLayout(mobile, 'mobile'), true);
  assert.equal(isCanvasLayout(mobile, 'display'), false);
  assert.equal(mobile.nodes.find(node => node.id === 'captions')?.text, '');
  assert.equal(display.activeCourseId, null);
  display.nodes[0].rect.x = 0;
  assert.notEqual(defaultLayout('display').nodes[0].rect.x, 0);
});

test('resizing and dragging keep the rect within canvas bounds', () => {
  assert.deepEqual(clampRect({ x: -5, y: 999, width: 999, height: 80 }, { width: 320, height: 240 }),
    { x: 0, y: 160, width: 320, height: 80 });
  const display = defaultLayout('display');
  const resized = resizeCanvas(display, 320, 240, 'custom');
  assert.equal(isCanvasLayout(resized, 'display'), true);
  assert.equal(display.width, 1920);
});

test('invalid rectangles, fake dynamic contents and inactive course references are rejected', () => {
  const display = defaultLayout('display');
  const caption = display.nodes.find(node => node.id === 'captions')!;
  caption.text = '样例字幕';
  assert.equal(isCanvasLayout(display, 'display'), false);
  caption.text = '';
  caption.rect.x = display.width;
  assert.equal(isCanvasLayout(display, 'display'), false);
  caption.rect.x = 64;
  display.activeCourseId = 'unknown';
  assert.equal(isCanvasLayout(display, 'display'), false);
});

test('letter spacing keeps the prototype half-pixel increments', () => {
  const layout = defaultLayout('display');
  layout.nodes[0].style.spacing = 0.5;
  assert.equal(isCanvasLayout(layout, 'display'), true);
  layout.nodes[0].style.spacing = 0.2;
  assert.equal(isCanvasLayout(layout, 'display'), false);
});

test('互动展示节点接受鲁宝宝上屏播报开关，缺省保持开启且非法值被拒', () => {
  const layout = defaultLayout('display');
  const questions = layout.nodes.find(node => node.id === 'questions')!;
  assert.equal(questions.options.botOverlay, undefined, '旧布局缺省按开启处理');
  questions.options.botOverlay = false;
  assert.equal(isCanvasLayout(layout, 'display'), true);
  questions.options.botOverlay = true;
  assert.equal(isCanvasLayout(layout, 'display'), true);
  (questions.options as { botOverlay?: unknown }).botOverlay = 'yes';
  assert.equal(isCanvasLayout(layout, 'display'), false);
});

test('legacy default typography upgrades to the larger defaults while custom styles stay', () => {
  const legacy = defaultLayout('display');
  const title = legacy.nodes.find(node => node.id === 'title')!;
  const course = legacy.nodes.find(node => node.id === 'course')!;
  const clock = legacy.nodes.find(node => node.id === 'clock')!;
  title.style = { ...title.style, size: 48, color: '#242923' };
  delete title.style.weight;
  clock.style = { ...clock.style, size: 28, color: '#242923' };
  delete clock.style.weight;
  course.style = { ...course.style, size: 30, weight: undefined };
  delete course.style.weight;
  const upgraded = upgradeLegacyTypography(legacy);
  const nextTitle = upgraded.nodes.find(node => node.id === 'title')!;
  const nextClock = upgraded.nodes.find(node => node.id === 'clock')!;
  const nextCourse = upgraded.nodes.find(node => node.id === 'course')!;
  assert.equal(nextTitle.style.size, 64);
  assert.equal(nextClock.style.size, 36);
  assert.equal(nextClock.style.weight, 500);
  assert.equal(nextTitle.style.color, '#1d2129');
  assert.equal(nextCourse.style.size, 30, '自定义样式不被覆盖');
  assert.equal(nextCourse.style.weight, undefined);
  assert.deepEqual(upgradeLegacyTypography(upgraded), upgraded);
});

test('现场同学模块：合并在线同学与举手发言，默认关闭、只读实时', () => {
  assert.equal(moduleLabels.presence, '现场同学');
  assert.equal(isForcedLiveText('presence'), true, '现场同学为强制实时节点，不可人工覆盖文字');
  assert.equal('raise' in moduleLabels, false, '举手发言不再是独立模块');
  assert.equal('online' in moduleLabels, false, '在线同学不再是独立模块');
  const display = defaultLayout('display');
  const presence = display.nodes.find(node => node.id === 'presence')!;
  assert.ok(presence, '默认大屏布局包含现场同学节点');
  assert.equal(presence.enabled, false, '默认关闭，由控台「模块显示」开启');
  assert.equal(presence.text, '');
  assert.deepEqual(presence.rect, { x: 1310, y: 850, width: 548, height: 190 }, '两行版大屏默认高度 190');
  assert.equal(presence.options.presenceLayout, 'two-row', '新节点带两行版标记');
  assert.equal(isCanvasLayout(display, 'display'), true);
  const mobilePresence = defaultLayout('mobile').nodes.find(node => node.id === 'presence')!;
  assert.equal(mobilePresence.enabled, false);
  assert.deepEqual(mobilePresence.rect, { x: 60, y: 1770, width: 960, height: 130 }, '两行版手机默认高度 130');
  assert.equal(isCanvasLayout(defaultLayout('mobile'), 'mobile'), true);
  // 非法布局标记被拒绝。
  (presence.options as { presenceLayout?: unknown }).presenceLayout = 'grid';
  assert.equal(isCanvasLayout(display, 'display'), false);
  (presence.options as { presenceLayout?: unknown }).presenceLayout = 'two-row';
  // 缺少该节点（旧布局）时自动补齐为默认关闭节点。
  for (const surface of ['display', 'mobile'] as const) {
    const full = defaultLayout(surface);
    const legacy = { ...full, nodes: full.nodes.filter(node => node.id !== 'presence') };
    assert.equal(isCanvasLayout(legacy, surface), false, '旧布局缺少节点时按旧契约不完整');
    const completed = ensureLayoutNodes(legacy, surface);
    assert.equal(completed.nodes.find(node => node.id === 'presence')?.enabled, false);
    assert.equal(isCanvasLayout(completed, surface), true, surface + ' 补齐后通过契约校验');
    assert.equal(ensureLayoutNodes(completed, surface), completed, '已补齐布局原样返回');
  }
});

test('现场同学模块：旧布局的举手发言/在线同学合并为一个节点并保留开关与位置', () => {
  for (const surface of ['display', 'mobile'] as const) {
    const full = defaultLayout(surface);
    const presence = full.nodes.find(node => node.id === 'presence')!;
    const raiseNode = { ...presence, id: 'raise', enabled: false,
      rect: { x: 100, y: 120, width: 420, height: 90 } };
    const onlineNode = { ...presence, id: 'online', enabled: true,
      rect: { x: 200, y: 220, width: 300, height: 80 } };
    const legacy = { ...full, nodes: [...full.nodes.filter(node => node.id !== 'presence'),
      raiseNode as unknown as typeof presence, onlineNode as unknown as typeof presence] };
    assert.equal(isCanvasLayout(legacy, surface), false, '旧节点不在当前契约内');
    const merged = ensureLayoutNodes(legacy, surface);
    const node = merged.nodes.find(item => item.id === 'presence');
    assert.ok(node, surface + ' 合并出只有现场同学的节点');
    assert.equal(node.enabled, true, '任一旧节点开启则新节点开启');
    // 沿用已启用节点（在线同学）的位置与底边，高度按两行版一次性增高。
    assert.deepEqual(node.rect, surface === 'display'
      ? { x: 200, y: 110, width: 300, height: 190 }
      : { x: 200, y: 170, width: 300, height: 130 }, '沿用已启用节点（在线同学）的位置');
    assert.equal(node.rect.y + node.rect.height, 300, '底边保持不变');
    assert.equal(node.options.presenceLayout, 'two-row');
    assert.equal(merged.nodes.some(item => String(item.id) === 'raise' || String(item.id) === 'online'), false);
    assert.equal(isCanvasLayout(merged, surface), true, surface + ' 合并后通过契约校验');
    assert.equal(ensureLayoutNodes(merged, surface), merged, '合并幂等');

    // 两个旧节点都关闭：新节点关闭，位置取在线同学（或默认）。
    const bothOff = { ...legacy, nodes: legacy.nodes.map(item => ({ ...item, enabled: false })) };
    const mergedOff = ensureLayoutNodes(bothOff, surface);
    assert.equal(mergedOff.nodes.find(item => item.id === 'presence')?.enabled, false);

    // 只有举手节点开启：沿用举手节点的矩形，且已存在现场同学节点时不再重复合并。
    const raiseOnly = { ...legacy, nodes: legacy.nodes.map(item =>
      String(item.id) === 'raise' ? { ...item, enabled: true } : String(item.id) === 'online' ? { ...item, enabled: false } : item) };
    const mergedRaise = ensureLayoutNodes(raiseOnly, surface);
    assert.deepEqual(mergedRaise.nodes.find(item => item.id === 'presence')?.rect, surface === 'display'
      ? { x: 100, y: 20, width: 420, height: 190 }
      : { x: 100, y: 80, width: 420, height: 130 });
  }
});

test('现场同学模块：旧单行尺寸一次性增高到两行版，带标记后不再覆盖用户尺寸', () => {
  for (const surface of ['display', 'mobile'] as const) {
    const full = defaultLayout(surface);
    const legacyRect = surface === 'display'
      ? { x: 1310, y: 936, width: 548, height: 112 }
      : { x: 60, y: 1830, width: 960, height: 80 };
    const legacyNode = { ...full.nodes.find(node => node.id === 'presence')!, rect: legacyRect, options: {} };
    const legacy = { ...full, nodes: full.nodes.map(node => node.id === 'presence' ? legacyNode : node) };
    assert.equal(isCanvasLayout(legacy, surface), true, '旧单行尺寸仍通过契约校验');
    const upgraded = ensureLayoutNodes(legacy, surface);
    const node = upgraded.nodes.find(item => item.id === 'presence')!;
    assert.equal(node.options.presenceLayout, 'two-row');
    assert.equal(node.rect.height, surface === 'display' ? 190 : 130, '增高到两行版默认高度');
    assert.equal(node.rect.y + node.rect.height, legacyRect.y + legacyRect.height, '底边保持不动');
    assert.ok(node.rect.y >= 0 && node.rect.y + node.rect.height <= upgraded.height, '增高后仍在画布内');
    assert.equal(isCanvasLayout(upgraded, surface), true);
    assert.equal(ensureLayoutNodes(upgraded, surface), upgraded, '迁移幂等');
    // 已带标记后用户手动调小尺寸，不再被覆盖。
    const manual = {
      ...upgraded,
      nodes: upgraded.nodes.map(item => item.id === 'presence'
        ? { ...item, rect: { ...item.rect, height: 60 } } : item),
    };
    assert.equal(isCanvasLayout(manual, surface), true);
    assert.equal(ensureLayoutNodes(manual, surface), manual, '用户手动尺寸保留');
  }
  // 高度已足够（不带标记的 150+ 节点）不动几何，也不写入标记。
  const full = defaultLayout('display');
  const tall = {
    ...full,
    nodes: full.nodes.map(node => node.id === 'presence'
      ? { ...node, rect: { ...node.rect, y: 850, height: 160 }, options: {} } : node),
  };
  assert.equal(ensureLayoutNodes(tall, 'display'), tall);
});

test('已下线的大屏模块：实时字幕、互动弹幕与实时互动数据默认为关闭，历史布局读取时自动关闭且节点保留', () => {
  assert.equal(isRetiredDisplayModule('captions'), true);
  assert.equal(isRetiredDisplayModule('danmaku'), true);
  assert.equal(isRetiredDisplayModule('data'), true);
  assert.equal(isRetiredDisplayModule('minutes'), false);
  for (const surface of ['display', 'mobile'] as const) {
    const layout = defaultLayout(surface);
    assert.equal(layout.nodes.find(node => node.id === 'captions')?.enabled, false);
    assert.equal(layout.nodes.find(node => node.id === 'danmaku')?.enabled, false);
    assert.equal(layout.nodes.find(node => node.id === 'data')?.enabled, false);
    assert.equal(isCanvasLayout(layout, surface), true);
  }
  // 历史大屏布局把已下线模块打开：读取时统一关闭，节点数据保留（兼容旧契约）。
  const display = defaultLayout('display');
  const legacy = { ...display, nodes: display.nodes.map(node =>
    node.id === 'captions' || node.id === 'danmaku' || node.id === 'data' ? { ...node, enabled: true } : node) };
  assert.equal(isCanvasLayout(legacy, 'display'), true);
  const normalized = ensureLayoutNodes(legacy, 'display');
  assert.equal(normalized.nodes.find(node => node.id === 'captions')?.enabled, false);
  assert.equal(normalized.nodes.find(node => node.id === 'danmaku')?.enabled, false);
  assert.equal(normalized.nodes.find(node => node.id === 'data')?.enabled, false);
  assert.equal(normalized.nodes.length, legacy.nodes.length, '节点保留用于兼容旧契约');
  assert.equal(isCanvasLayout(normalized, 'display'), true);
  assert.equal(ensureLayoutNodes(normalized, 'display'), normalized, '迁移幂等');
  // 手机端实时字幕开关仍由 mobile.captions 控制，不被大屏迁移影响；手机端不涉及大屏数据模块。
  const mobile = defaultLayout('mobile');
  const mobileOn = { ...mobile, nodes: mobile.nodes.map(node =>
    node.id === 'captions' ? { ...node, enabled: true } : node) };
  assert.equal(ensureLayoutNodes(mobileOn, 'mobile'), mobileOn, '手机布局不被改动');
});
