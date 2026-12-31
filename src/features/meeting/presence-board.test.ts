import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const canvas = readFileSync(new URL('./meeting-canvas.tsx', import.meta.url), 'utf8');
const wall = readFileSync(new URL('./interaction-wall.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../admin/admin-director-panel.tsx', import.meta.url), 'utf8');
const board = readFileSync(new URL('./presence-board.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('./presence-board.css', import.meta.url), 'utf8');
const wallCss = readFileSync(new URL('./interaction-wall.css', import.meta.url), 'utf8');

test('现场同学是单个合并画布模块：在线同学与举手不再各自成节点，控台只有一个开关', () => {
  assert.match(canvas, /case 'presence':[\s\S]*?<PresenceBoard meetingId=\{meetingId\}/);
  assert.ok(!/case 'raise'|case 'online'/.test(canvas), '旧的两个独立模块分支已移除');
  assert.ok(!canvas.includes("node.id !== 'online'"), 'visibleNodes 不再屏蔽在场节点');
  assert.ok(!wall.includes('PresenceHead'), '互动墙已移除统一在场栏');
  assert.ok(!wall.includes('wall-presence'), '互动墙不再渲染在场胶囊');
  assert.ok(!/metrics=\{interactionMetrics\}/.test(wall), '互动墙不再接收 metrics');
  assert.ok(panel.includes("layout.nodes.filter(node => node.id !== 'qr' && !isRetiredDisplayModule(node.id))"), '模块显示列表只列出当前模块');
  assert.ok(!canvas.includes("'raise', 'online'"), '双击编辑守卫同步为 presence');
});

test('现场同学两行版：举手平铺不重叠 + 在线叠放，独立量尺、缩放防裁剪与 +N', () => {
  assert.ok(board.includes('现场同学'));
  assert.match(board, /interactionScore \?\? 0/);
  assert.match(board, /b\.rate - a\.rate \|\| b\.score - a\.score/);
  assert.match(board, /a\.raised !== b\.raised\) return a\.raised \? -1 : 1/, '举手者排到最前');
  assert.match(board, /function PresenceRow\(\{ kind, people, scaleKey \}: \{ kind: 'raised' \| 'online'/,
    '举手行与在线行各自一行');
  assert.match(board, /const raised = useMemo\(\(\) => people\.filter\(person => person\.raised\)/);
  assert.match(board, /const online = useMemo\(\(\) => people\.filter\(person => !person\.raised\)/);
  assert.match(board, /presence-row-measure[\s\S]*?data-pp/, '每行独立隐藏量尺');
  assert.match(board, /presence-avatar-more[\s\S]*?\+\{shown}/);
  assert.match(board, /presence-hand-badge/);
  assert.match(board, /'--pp-scale': layout\.scale/, '按可用高度整体缩放字号');
  assert.match(board, /hideOnline/, '空间不够时收起在线行，优先保证举手头像完整');
  assert.match(board, /data-row=\{kind\}/);
  assert.match(board, /data-two-rows=/);
  // CSS：举手行平铺留间隙（不重叠）、在线行叠放、安全边距、缩放、波纹收小与减少动态效果。
  assert.match(css, /\.presence-row-list-online \{\s*gap: 0;/);
  assert.match(css, /\.presence-row-list-raised \{[\s\S]*?column-gap: \.36em;/);
  assert.match(css, /--pp-size:\s*3\.05em;/);
  assert.match(css, /--pp-pitch:\s*2\.5em;/);
  assert.match(css, /\.presence-row-list-raised \.presence-item \{[\s\S]*?padding: \.38em \.42em \.34em;/);
  assert.match(css, /\.presence-row-online \{[\s\S]*?padding-inline: calc\(\(var\(--pp-size\) - var\(--pp-pitch\)\) \/ 2 \+ \.34em\);/);
  assert.match(css, /\.presence-name \{[\s\S]*?text-align: center;[\s\S]*?text-overflow: ellipsis;/);
  assert.match(css, /\.presence-item\[data-raised\] \.presence-avatar-wrap \{[\s\S]*?animation: presence-pop/);
  assert.match(css, /@keyframes presence-hand-wave/);
  assert.match(css, /@keyframes presence-ripple \{[\s\S]*?scale\(1\.12\)/);
  assert.doesNotMatch(css, /scale\(1\.42\)/, '波纹收小，不再超出安全边距');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none;/);
  assert.ok(!board.includes('presence-board-measure'), '旧单行量尺已移除');
  assert.ok(!board.includes('presence-board-list'), '旧单行列表已移除');
});

test('高频问题每条含头像 + 姓名胶囊 + 正文，作者名纳入流式重测签名', () => {
  const hot = wall.slice(wall.indexOf('function HotQuestions'), wall.indexOf('export function InteractionWall'));
  assert.match(hot, /const authorOf = \(item: WallEntry\) => item\.authorName\?\.trim\(\) \|\| \(item\.bot === true \? '鲁宝宝' : '同学'\);/,
    '姓名取值与聊天流一致，缺失时回退鲁宝宝/同学');
  assert.match(hot, /signature: `\$\{mode\}:\$\{items\.map\(item => `\$\{item\.id\}:\$\{authorOf\(item\)\}:\$\{item\.text\.length\}`\)/,
    '作者名并入 signature，姓名补全或变更后触发重测');
  assert.match(hot, /<SpeakerAvatar name=\{author\}[\s\S]*?className="wall-hot-avatar"[\s\S]*?<span className=\{'wall-hot-name' \+ \(bot \? ' wall-name-bot' : ''\)\} title=\{author\}>\{author\}<\/span>[\s\S]*?<span className="wall-hot-text"/,
    '每条高频问题按 头像 → 姓名 → 正文 顺序渲染');
  assert.match(wallCss, /\.wall-hot-name \{[\s\S]*?max-width: 8em;[\s\S]*?font-size: calc\(var\(--wall-meta\) \* \.92\);[\s\S]*?text-overflow: ellipsis;/,
    '姓名胶囊按高频条 meta 尺度，超长单行省略');
  assert.match(wallCss, /\.wall-hot-name\.wall-name-bot \{[\s\S]*?background: var\(--blue-soft\);[\s\S]*?color: var\(--blue-text\);/,
    '鲁宝宝姓名沿用蓝色胶囊');
});

test('高频问题仅两条及以内静态铺开，不自动上下循环', () => {
  const hot = wall.slice(wall.indexOf('function HotQuestions'), wall.indexOf('export function InteractionWall'));
  assert.match(hot, /const staticList = items\.length <= 2;/, '两条及以内标记为静态');
  assert.match(hot, /enabled: items\.length > 0 && !staticList,/, '静态时不启动流式滚动');
  assert.match(hot, /loop: !staticList,/, '静态时不循环');
  assert.match(hot, /'wall-hot' \+ \(staticList \? ' is-static' : ''\)/, '静态样式类');
  assert.match(wallCss, /\.wall-hot\.is-static \{ max-height: 70%; \}/, '静态时放宽 40% 限高');
});
