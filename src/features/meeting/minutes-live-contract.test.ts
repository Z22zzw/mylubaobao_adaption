import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

// 两条界面契约靠静态源码守住：它们都曾以"看起来很合理"的形式退化过——
// 暂停/结束后纪要模块被成文总结顶替，以及 pending 期间仍用整秒轮询导致逐行总结一秒一跳。
const canvas = readFileSync(new URL('./meeting-canvas.tsx', import.meta.url), 'utf8');
const session = readFileSync(new URL('./use-meeting-session.ts', import.meta.url), 'utf8');
const board = readFileSync(new URL('./minutes-phases-board.tsx', import.meta.url), 'utf8');
const summaryDoc = readFileSync(new URL('./minutes-summary.tsx', import.meta.url), 'utf8');

test('画布上的纪要模块恒为实时态，成文总结只在展开层出现', () => {
  assert.ok(!/allowNarrative=\{phase === 'paused'/.test(canvas),
    '暂停/结束不得把画布纪要模块切成成文总结');
  assert.ok((canvas.match(/allowNarrative=\{false\}/g) ?? []).length >= 2,
    '标准整卡与独立纪要模块都必须显式拒绝成文总结');
  // 内嵌视图恒按实时态构造：preferLive 恒 true，narrative 不会被带进画布。
  assert.match(canvas,
    /buildMinutesBoardView\(dynamicContent\.minutes\?\.minutesView, overrideText, dynamicContent\.minutes\?\.text, true\)/,
    '画布纪要视图必须恒用实时态构造');
  // 非现场记录时只说「实时纪要」，不谎报正在逐字上屏。
  assert.match(canvas, /const live = view\.source === 'live' && recording;/,
    '逐字上屏提示必须受现场记录状态约束');
});

test('成文总结逐行落库期间按毫秒级轮询，不再等整秒', () => {
  assert.match(session, /summaryPending \? 50 : livePhase \? 200 : 1_000/,
    'pending 期间必须是 50ms 轮询，否则逐行总结会一秒一跳');
  assert.match(session, /const summaryPending = snapshot\?\.phase === 'ended' && snapshot\?\.dynamicContent\?\.minutes\?\.minutesView\?\.pending === true;/,
    '只有结束态的 pending 才触发毫秒级轮询；课中 pending 只用于整理中提示');
});

test('课中草稿与整理中提示同时进入测量层与可见层，0 段时也有实时内容或整理提示', () => {
  assert.match(board, /const pending = view\.pending === true && phase === 'running';/,
    '课中整理中提示取自服务端 MinutesView.pending（仅请求在途时为真）');
  assert.match(board, /\{pending && <PendingRow measure hasDraft=\{!!draft\} \/>\}/, '测量层需带 measure 探针并区分是否有草稿');
  assert.match(board, /\{pending && fit\.pending && <PendingRow hasDraft=\{!!draft\} \/>\}/, '可见层按 fit.pending 决定是否渲染 PendingRow，否则测量高度与真实内容不一致');
  assert.match(board, /if \(pending && pendingShown\) parts\.push\(pendingH\)/, '高度求解必须计入 pending 行（可让位隐藏）');
  assert.match(board, /正在整理刚才的讲解…/);
  assert.match(board, /正在更新本段要点…/);
  // 实时草稿卡同样进入测量层与可见层，避免先出草稿后撑破容器。
  assert.ok((board.match(/<DraftItem draft=\{draft\} now=\{nowTick\}/g) ?? []).length >= 2,
    '草稿卡必须同时出现在测量层与可见层');
  assert.match(board, /if \(draftH > 0\) parts\.push\(draftH\)/, '草稿卡高度不依赖阶段数：0 阶段时同样参与求解');
  assert.match(board, /实时总结/, '草稿卡需标注「实时总结」，与正式阶段区分');
});

test('结束收口阶段版即时展示并显示整理中提示，状态随 pending 清除', () => {
  assert.match(summaryDoc, /\{pending && \(/, 'ClassSummaryDoc 需渲染 pending 行');
  assert.match(summaryDoc, /ms-class-pending/);
  assert.match(summaryDoc, /正在整理课堂要点…/);
  assert.match(canvas, /const minutesPending = summaryPhase && dynamicContent\.minutes\?\.minutesView\?\.pending === true;/,
    '画布只在结束态且后端标记 pending 时显示收口提示');
  assert.match(canvas, /pending=\{view\.pending\}/, '内嵌纪要需透传 MinutesView.pending');
});

test('课堂纪要聚焦内容：不显示「本堂脉络」「更早阶段」说明文字与展开按钮', () => {
  assert.ok(!/mph-label|mph-earlier|earlierText/.test(board), '不再渲染说明性小标题与「更早 N 个阶段」');
  assert.ok(!board.includes('>本堂脉络<'), '不再渲染「本堂脉络」');
  assert.ok(!board.includes('更早 ${'), '不再拼接更早阶段文案');
  assert.ok(!board.includes('ExpandToggle') && !board.includes('minutes-expand-toggle'), '课堂纪要不再渲染展开/收起按钮');
  assert.ok(!canvas.includes('onToggleMinutesExpand'), '画布不再传递课中纪要展开回调');
  assert.ok(!canvas.includes('toggleMinutesExpand'), '课中展开层已移除，展开只属于结束态总结');
});

test('纪要视图在没有新字幕时也会刷新画布（阶段、草稿、失败状态）', () => {
  assert.match(session, /id === 'minutes' && minutesViewSignature\(next\) !== previousMinutesSig/,
    '快照比较必须包含 minutesView 的轻量签名，否则草稿/阶段/失败提示会在无新字幕时停在旧画面');
  assert.match(session, /function minutesViewSignature\(/, '用标量状态签名替代整份 minutesView 的 JSON.stringify');
});

test('课中空态只在请求在途时说「正在整理」，跳过整理后如实说明', () => {
  assert.match(board, /const emptyText = minutesEmptyText\(liveStatus, running\)/,
    '空态文案必须走 minutesEmptyText，避免 0 阶段时用总字数永久显示「正在整理」');
  assert.ok(!board.includes('正在整理本段要点'), '已删除的「正在整理本段要点」文案不得回归');
});

// A1：眉题曾在画布小节点里继承 36px 字号、把阶段列表挤出容器并裁成半行。
const boardCss = readFileSync(new URL('./minutes-phases-board.css', import.meta.url), 'utf8');

test('A1：眉题只在讲台整屏/展开层渲染，画布小节点只保留阶段脉络与草稿', () => {
  assert.match(board, /const showHead = expanded && \(!!narrative \|\| !!headStream\)/,
    '眉题必须同时满足展开态与有内容，小节点恒不显示');
  assert.ok((board.match(/\{showHead &&/g) ?? []).length >= 2,
    '测量层与可见层都必须只在 showHead 时渲染眉题，避免小节点被眉题占高');
  // 阶段优先：先用 0 眉题高度求解阶段数量，再按剩余高度逐级决定眉题级别。
  assert.match(board, /let result = total \? solve\(readHeights\(\), 0\)/,
    '先求解放得下的阶段数，不得让眉题把阶段挤掉');
  assert.match(board, /if \(fitsWith\(headFullH\)\) head = 'full';\s*else if \(fitsWith\(headTitleH\)\) head = 'title';/,
    '眉题按剩余高度 full → title → none 降级');
});

test('A1：眉题样式走画布字号尺度并限行，不得再出现无样式的大字号标题', () => {
  assert.match(boardCss, /\.mph-summary-title\s*\{[\s\S]*?font-size:\s*calc\(var\(--board-text, 16px\) \* 1\.18\)/,
    '眉题标题必须跟随 --board-text 缩放，不继承节点默认字号');
  assert.match(boardCss, /\.mph-summary-deck\s*\{[\s\S]*?font-size:\s*calc\(var\(--board-text, 16px\) \* \.96\)/,
    '导语必须小于正文字号');
  assert.match(boardCss, /\.mph-summary-title\s*\{[\s\S]*?-webkit-line-clamp:\s*2/,
    '标题最多两行，超出省略');
  assert.match(boardCss, /\.mph-summary-points li\s*\{[\s\S]*?text-overflow:\s*ellipsis/,
    '核心要点单行省略');
  assert.match(boardCss, /\[data-head='none'\] \.mph-summary\s*\{ display:\s*none; \}/,
    '数据级别 none 时 CSS 兜底隐藏眉题');
});

test('B1：流式字段增量逐字渲染并带光标，整行校验后由正式字段接管', () => {
  assert.match(board, /const draftStream = view\.stream\?\.draft/, '草稿流式增量来自 view.stream.draft');
  assert.match(board, /const headStream = view\.stream\?\.head/, '眉题流式增量来自 view.stream.head');
  assert.match(board, /const title = \(stream\?\.title \?\? ''\)\.trim\(\) \|\| draft\?\.title/,
    '草稿标题优先显示正在生成的增量，未开始时回退已提交草稿');
  assert.match(board, /const conclusion = \(stream\?\.conclusion \?\? ''\)\.trim\(\) \|\| draft\?\.conclusion/,
    '草稿结论同样增量优先');
  assert.match(board, /active === 'title' && <Caret \/>/, '光标标在正在输出的字段末尾');
  assert.match(boardCss, /\.mph-caret\s*\{[\s\S]*?animation:\s*mph-caret-blink/, '光标需有闪烁动效');
  const liveContract = readFileSync(new URL('../../server/modules/minutes/minutes-contract.ts', import.meta.url), 'utf8');
  assert.match(liveContract, /liveSummaryMinIntervalMs:\s*0/, '眉题在有新阶段定稿时立即整理，不再等 60 秒');
  assert.match(liveContract, /draftDebounceMs:\s*600/, '新定稿防抖 0.6 秒后触发实时总结更新');
  assert.match(liveContract, /draftMaxIntervalMs:\s*8_000/, '连续讲话时最长 8 秒刷新一次实时总结');
});

// 0 阶段只有实时草稿时，草稿曾不参与高度求解；溢出被 flex 压缩成文字层叠 + 底部裁半行。
test('草稿在 0 阶段也参与高度求解，并按 full → compact → title 降级；内容子项禁止被压缩', () => {
  assert.match(board, /type DraftFit = 'full' \| 'compact' \| 'title' \| 'none'/, '草稿需有完整降级档（含让位隐藏）');
  assert.match(board, /const draftFits: readonly DraftFit\[\] = \['full', 'compact', 'title', 'none'\]/);
  assert.match(board, /let result = total \? solve\(readHeights\(\), 0\) : \{ count: 0 \}/, '0 阶段不走阶段求解');
  assert.ok((board.match(/<DraftItem draft=\{draft\} now=\{nowTick\} measure stream=\{draftStream\} fit=/g) ?? []).length === 3,
    '测量层需渲染三档草稿探针');
  assert.match(board, /data-fit=\{fit\} data-draft-probe=\{measure \? fit : undefined\}/, '可见层与探针共用同一 fit 属性');
  assert.match(boardCss, /\.mph-content > \* \{ flex-shrink: 0; \}/, '内容子项不得被压缩，避免文字层叠');
  assert.match(boardCss, /\.mph-draft\[data-fit='compact'\] \.mph-draft-points li:nth-child\(n\+3\) \{ display: none; \}/);
  assert.match(boardCss, /\.mph-draft\[data-fit='title'\] \.mph-draft-conclusion/, 'title 档只保留标题行');
});

// 节点较矮且同时出现警示行时，曾因阶段数下限 1 + 草稿下限 title 仍放不下，导致警示行被内容区底部裁成半行字。
test('高度不足时阶段可让位到 0、草稿可隐藏、警示可退到单行或隐藏，绝不再裁半行', () => {
  assert.match(board, /for \(let count = total; count >= 0; count -= 1\) \{/, '阶段数必须允许降到 0');
  assert.ok(!board.includes('result = { count: 1 }'), '不得再强制保留一个阶段而让内容溢出');
  assert.match(board, /draftFit = pickDraft\([^)]*\) \?\? 'none'/, '草稿最低档可让位隐藏');
  assert.match(board, /type WarnFit = 'full' \| 'single' \| 'none'/, '警示需有完整/单行/隐藏三档');
  assert.match(board, /warnFit = fits\(result\.count, 0, 'single', pendingShown\) \? 'single' : 'none'/, '警示放不下时先退单行再隐藏');
  assert.match(board, /\{pending && fit\.pending && <PendingRow/, '整理中提示行在极窄时也要能隐藏，避免被裁半行');
  assert.ok((board.match(/data-warn-probe="full"/g) ?? []).length >= 1 && (board.match(/data-warn-probe="single"/g) ?? []).length >= 1,
    '测量层需分别测量警示完整与单行高度');
  assert.match(boardCss, /\.mph-warn\[data-warn-fit='single'\],\s*\.mph-warn\[data-warn-probe='single'\]\s*\{[\s\S]*?text-overflow:\s*ellipsis;/, '单行档必须显式省略而非裁切');
});

test('底部实时字幕为独立固定页脚：不随上方内容重排移动、固定单行高度、内容按剩余高度求解', () => {
  // 实时字幕必须在 .mph-content 之外作为 .mph-body 的固定页脚，否则上方阶段/草稿/整理中行高度变化会带着字幕上下跳动。
  assert.ok(board.indexOf('</div>\n        {showLive && (') > 0, '实时字幕必须渲染在 .mph-content 容器之后，不再混入内容流');
  assert.ok(board.indexOf('<div className="mph-content" ref={contentRef}>') > 0, '.mph-content 需挂 ref 作为测量基准');
  assert.ok(!board.includes('data-live-probe') && !board.includes('if (showLive) parts.push(liveH)'),
    '字幕不参与内容高度求解，避免逐字更新触发上方内容重排');
  assert.match(board, /const height = content\.clientHeight;/, '内容区可用高度取 .mph-content 实际高度（已扣除页脚占位）');
  assert.match(board, /showLive \? '1' : '0'/, '字幕文本变化不触发内容测量重算');
  assert.match(boardCss, /\.mph-body\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*column;/, '正文区为纵向分栏：内容区 + 固定页脚');
  assert.match(boardCss, /\.mph-content\s*\{[\s\S]*?flex:\s*1 1 0;/, '内容区占据页脚之外的全部剩余高度，不得撑出或被页脚压缩');
  assert.match(boardCss, /\.mph-live\s*\{[\s\S]*?height:\s*calc\(1\.45em \+ \.5em \+ 1px\);/, '字幕固定单行高度，逐字更新不改变行高');
  assert.match(boardCss, /\.mph-live\s+span\s*\{[\s\S]*?white-space:\s*nowrap;[\s\S]*?text-overflow:\s*ellipsis;/, '字幕单行省略，不换行撑高');
});


test('测量前先回中性档再量探针，阶段紧凑档不得波及草稿（防止折叠高度被误判为完整高度）', () => {
  const reset = board.indexOf("root.dataset.compact = 'full'");
  const draftProbe = board.indexOf("querySelectorAll<HTMLElement>('[data-draft-probe]')");
  const warnProbe = board.indexOf("querySelector<HTMLElement>('[data-warn-probe=\"full\"]')");
  assert.ok(reset > 0 && reset < draftProbe && reset < warnProbe,
    '必须在读取任何探针高度之前把 compact/density 复位到中性档');
  assert.match(board, /if \(height <= 0\) \{[\s\S]*?draft: 'none', warn: 'none', pending: false/, '内容区 0 高时清空内容而非保留旧档位溢出');
  assert.match(boardCss, /\.canvas-minutes-phases\[data-compact='title'\] \.mph-phase:not\(\.mph-draft\) \.mph-conclusion/, '阶段紧凑档只作用于正式阶段');
});

test('纪要过程状态改为浅灰状态行：未识别新字幕 / 正在自动重试不再标红', () => {
  assert.ok(!/\.mph-warn\s*\{[^}]*var\(--danger/.test(boardCss), '.mph-warn 不再使用危险红');
  assert.match(boardCss, /\.mph-warn\s*\{[^}]*color:\s*var\(--t3\)/, '状态行使用浅灰辅助文字色');
  assert.match(boardCss, /\.mph-warn::before\s*\{[^}]*border-radius:\s*50%/, '状态行前置小圆点');
  assert.match(boardCss, /\.mph-warn\[data-tone='retrying'\]::before\s*\{[^}]*animation:/, '重试中仅圆点轻微呼吸，不整行变红');
  assert.match(boardCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.mph-warn::before \{ animation: none; \}/, '减少动效下停用呼吸');
  assert.match(board, /data-tone=\{warnTone\} data-warn-fit=\{fit\.warn\} role="status"/, '组件按状态输出 data-tone');
  assert.match(boardCss, /\.mph-empty\s*\{[^}]*color:\s*var\(--t3\)/, '空态文案同用浅灰');
  const canvasCss = readFileSync(new URL('./meeting-canvas.css', import.meta.url), 'utf8');
  assert.match(canvasCss, /\.minutes-empty \{[^}]*color:\s*var\(--t3\)/, '「正在生成中」类空态浅灰');
});
