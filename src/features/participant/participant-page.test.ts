import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

// 参与页脚本是原生前端资源，不以模块方式被 tsc 检查；历史上曾出现
// admin.js 用裸前缀 'admin' 取面板（HTML 实际是 admin-sidebar）导致 refresh 抛错、
// 底部功能按钮全部隐藏却无测试发现。这里以静态契约守住脚本与 HTML 的 id 一致性。
const html = readFileSync(new URL('./participant.html', import.meta.url), 'utf8');
const adminJs = readFileSync(new URL('./participant-admin.js', import.meta.url), 'utf8');
const classworkJs = readFileSync(new URL('./participant-classwork.js', import.meta.url), 'utf8');
const participantJs = readFileSync(new URL('./participant.js', import.meta.url), 'utf8');

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]));

test('参与页：管理员面板脚本引用的所有 id 在 HTML 中真实存在', () => {
  for (const id of [
    'admin-sidebar', 'admin-form', 'admin-title', 'admin-instructions', 'admin-publish',
    'admin-current', 'admin-publication-list', 'admin-status',
  ]) {
    assert.ok(htmlIds.has(id), `participant.html 缺少管理员面板节点 id="${id}"`);
  }
});

test('参与页：管理员面板必须按完整 id 取 dialog，不能用裸前缀', () => {
  assert.match(adminJs, /getElementById\(\s*['"]admin-sidebar['"]\s*\)/, '必须用完整 id admin-sidebar 取面板');
  assert.doesNotMatch(adminJs, /getElementById\(\s*['"]admin['"]\s*\)/, '不得用裸 id admin 取面板');
  assert.doesNotMatch(adminJs, /\bpanel\s*=\s*element\(\)/, '不得用无参拼接函数取面板');
});

test('参与页：随堂作业面板用裸前缀取 section，该 section 必须在 HTML 存在', () => {
  assert.match(classworkJs, /const\s+panel\s*=\s*element\(\)/, 'classwork 仍以无参拼接取区块');
  assert.ok(htmlIds.has('classwork'), 'participant.html 必须含 id="classwork" 区块供其取用');
});

// 加号（发布作业卡）只给管理员：角色由服务端下发，学生身份不得显示。
test('参与页：发布作业卡加号只随服务端下发的管理员身份显示', () => {
  assert.match(participantJs, /const\s+isAdmin\s*=\s*result\.isAdmin\s*===\s*true/,
    'isAdmin 必须取自服务端回执，前端不自行推断');
  assert.match(participantJs, /adminTrigger\.hidden\s*=\s*!isAdmin/,
    '加号入口必须绑定 isAdmin：学生身份下隐藏');
  assert.match(participantJs, /classworkTrigger\.hidden\s*=\s*!result\.classwork;/,
    '随堂作业只看服务端是否下发 classwork：管理员同样能收到发布的题目');
  assert.doesNotMatch(participantJs, /classworkTrigger\.hidden\s*=\s*![^\n]*\|\|\s*isAdmin/,
    '不得再按 isAdmin 隐藏随堂作业入口');
});

// 直接隐藏按钮会留下空位：无可见功能图标时分割线必须一并隐藏，输入框吃满整条胶囊。
const participantCss = readFileSync(new URL('./participant.css', import.meta.url), 'utf8');

test('参与页：没有可见功能图标时底部胶囊不留缺口', () => {
  assert.match(participantCss, /\.dock-button\[hidden\]\s*\{\s*display:\s*none;?\s*\}/,
    '隐藏的功能按钮不得占位');
  assert.match(participantCss,
    /\.composer:not\(:has\(\.dock-button:not\(\[hidden\]\)\)\)\s+\.composer-divider\s*\{\s*display:\s*none;?\s*\}/,
    '没有任何可见 dock-button 时必须隐藏 1px 分割线，避免学生端留缺口');
});


// P3：发送消息一次完成——键盘回车/发送键提交、IME 保护、进房不弹键盘、发送成功后收起键盘复位页面、空闲状态行不占位。
test('参与页：回车/发送键一次提交并保护输入法，进房不弹键盘、发送后复位为未输入状态、空闲状态行不占位', () => {
  assert.match(participantJs, /if \(event\.key !== 'Enter' \|\| event\.shiftKey\) return;/,
    'Enter 直接发送，Shift+Enter 保留换行');
  assert.match(participantJs, /if \(composing \|\| event\.isComposing \|\| event\.keyCode === 229\) return;/,
    '输入法组合态与 keyCode 229 不得触发发送');
  assert.match(participantJs, /input\.addEventListener\('compositionstart'/);
  assert.match(participantJs, /input\.addEventListener\('compositionend'/);
  assert.match(participantJs, /if \(typeof form\.requestSubmit === 'function'\) form\.requestSubmit\(\);/,
    '回车走标准表单提交，复用既有发送与防重逻辑');
  // 发送中不锁输入框，允许继续输入下一条；重复提交只由 sending 守卫挡住。
  assert.doesNotMatch(participantJs, /input\.readOnly = sending === composer/, '发送中不得锁定输入框');
  // 课间可继续发心得感悟：只有会议未就绪或已结束才只读（提问意图由服务端按课间拒绝并提示）。
  assert.match(participantJs, /input\.readOnly = !meeting \|\| phase === 'ended';/);
  assert.doesNotMatch(participantJs, /phase === 'paused' \|\| phase === 'ended'/);
  // 成功后立即清空并收起键盘（回到未发送时的页面高度）；发送期间新输入的内容不能被误清。
  assert.match(participantJs, /if \(input\.value === text\) \{/, '仅当输入框仍是原文时才清空');
  assert.match(participantJs, /if \(roomOpen && !input\.readOnly && !input\.value\) input\.blur\(\);/,
    '发送成功后失焦收起键盘，回到未发消息时的状态');
  assert.doesNotMatch(participantJs, /if \(roomOpen && !input\.readOnly\) input\.focus\(\{ preventScroll: true \}\);/,
    '发送成功后不得强制保持输入框焦点与抬起的键盘');
  assert.match(participantJs, /composer\.submit\.addEventListener\('mousedown', event => event\.preventDefault\(\)\)/,
    '点发送按钮不把焦点从输入框抢走');
  const openRoom = /function openRoom\(\)[\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.doesNotMatch(openRoom, /composerInput\.focus\(|questionComposer\.input\.focus\(/,
    '进入现场互动不得自动聚焦输入框弹起键盘，只有学生点击输入框才弹起输入');
  assert.match(openRoom, /if \(roomTitle\) roomTitle\.focus\(\{ preventScroll: true \}\);/,
    '进房焦点给房间标题，保持内容优先且不失无障碍焦点管理');
  const closeRoom = /function closeRoom\([^)]*\)[\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.match(closeRoom, /questionComposer\.input\.blur\(\)/, '返回首页收起键盘');
  // 空闲时（状态与字数提示都隐藏）底部状态行不占位，避免键盘与输入框间空隙跳动。
  assert.match(participantCss, /\.composer-foot:not\(:has\(> :not\(\[hidden\]\)\)\)\s*\{\s*display:\s*none;?\s*\}/,
    '空状态行必须收起');
  assert.match(participantJs, /showSendStatus\(composer, \(composer === questionComposer && pausedSend \? '心得' : label\) \+ '已发送。', 1400\)/, '成功提示短暂展示后自动收起，课间心得文案为心得已发送');
});

// 现场问题：手机会议暂停/断线刷新一下就进不去，必须重新扫码。
// 根因是任何一次 401/410 都被当成「会议结束」，页面被永久关闭、凭证被清空。
// 这里用静态契约守住三条不可回退的行为。
test('参与页：一次断线不能销毁登录凭证，401/410 必须自愈重连而不是关闭页面', () => {
  const closeEntry = /function closeEntry\([^)]*\)[\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.ok(closeEntry, '必须保留 closeEntry 定义');
  assert.doesNotMatch(closeEntry, /token = null/, 'closeEntry 不得清空 token，否则刷新就要重新扫码');
  assert.doesNotMatch(participantJs, /token = null/, '任何地方都不应把 token 置空');
  assert.match(participantJs, /async function recover\(\)/, '必须存在身份自愈入口');
  assert.match(participantJs, /if \(lostIdentity\(error\)\) void recover\(\)/,
    '身份失效必须转成自愈重连');
  assert.match(participantJs, /error\.status === 410 && error\.code === 'INTERACTION_CLOSED'/,
    '只有入口关闭才算身份失效，功能级 410 不得牵连整页');
  assert.match(participantJs, /const identityKey = 'mylubaobao:participant:identity'/,
    'token 需与互动码解耦持久化，入口换码后仍能恢复身份');
  assert.match(participantJs, /rememberedInvite\(\)/, '刷新丢失 hash 时要能回填上次的互动码');
  assert.match(participantJs, /waiting: '互动入口暂时不可用/, '等待恢复时要有明确提示');
});

// 头像契约：手机端与讲台 / 控台统一用图片头像（/avatars/{asset}-128.webp + 256 2x），
// 首字只在图片加载失败时兜底，不能再把文字首字当常态渲染。
test('参与页：头像统一为图片渲染，学生名单 / 登录门 / 档案 / 列表带出服务端头像', () => {
  assert.match(participantJs, /img\.src = '\/avatars\/' \+ asset \+ '-128\.webp'/, '头像图片来自 /avatars/ 资源');
  assert.match(participantJs, /img\.srcset = '\/avatars\/' \+ asset \+ '-128\.webp 1x, \/avatars\/' \+ asset \+ '-256\.webp 2x'/,
    '头像提供 128/256 两档源集');
  assert.match(participantJs, /host\.classList\.add\('is-fallback'\);\s*host\.textContent = avatarInitial\(fallbackName\);/,
    '首字只在图片 error 时作为兜底');
  assert.doesNotMatch(participantJs, /av\.textContent = avatarInitial\(student\.name\)/, '登录门按钮不得直接用文字首字');
  assert.match(participantJs, /speakerAvatarElement\(student\.name, \{ className: 'gate-av', asset: student\.avatar \}\)/,
    '登录门头像按学生 avatar 渲染');
  assert.match(participantJs, /paintAvatar\(profileAvatar, selfAvatar\)/, '顶部档案入口头像用图片刷新');
  assert.match(participantJs, /paintAvatar\(profileHeroAvatar, selfAvatar\)/, '我的页头像用图片刷新');
  assert.match(participantJs, /speakerAvatarElement\(authorName, \{ className: 'q-av', asset: group\.authorAvatar \}\)/,
    '高频问题头像使用 authorAvatar 快照');
  assert.match(participantJs, /speakerAvatarElement\(displayName, \{ asset: item\.authorAvatar \}\)/,
    '现场流头像使用 authorAvatar 快照');
  assert.match(participantCss, /\.avatar > \.avatar-img\s*\{/, '头像容器样式已覆盖图片铺满');
  assert.doesNotMatch(html, /id="profile-avatar"[^>]*>参</, '档案头像占位不得写死文字首字');
  assert.doesNotMatch(html, /id="profile-hero-avatar"[^>]*>参</, '我的页头像占位不得写死文字首字');
});

// Phase C：手机端信息架构重做（首页壳 + 全屏现场房间；一页一个标题；身份信息只出现一次）。
test('参与页：首页 4 Tab + 全屏现场房间，登录与我的页不再重复身份字段', () => {
  assert.doesNotMatch(html, /class="[^"]*\bapp-bar\b/, '全局顶栏 .app-bar 已移除');
  assert.doesNotMatch(html, /id="student-profile-fields"/, '我的页不得出现姓名班级重复字段表');
  assert.doesNotMatch(html, /id="live-badge"/, '直播中徽标已移除');
  assert.doesNotMatch(html, /id="welcome-card"/, '首页不再放欢迎弹层卡');
  assert.ok(htmlIds.has('home-shell') && htmlIds.has('room-view'), '首页壳与全屏房间同时存在');
  for (const id of ['home-live-entry', 'home-live-summary', 'home-live-time', 'home-live-unread',
    'home-bot-preview', 'home-bot-list', 'home-banner']) {
    assert.ok(htmlIds.has(id), `首页现场缺少节点 id="${id}"`);
  }
  for (const id of ['mine-classwork', 'mine-learner', 'mine-minutes', 'mine-empty', 'mine-footnote',
    'profile-hero', 'profile-hero-avatar', 'profile-hero-name', 'profile-hero-note', 'identity-open', 'identity-label']) {
    assert.ok(htmlIds.has(id), `我的页缺少节点 id="${id}"`);
  }
  // 一个 Tab 一个页面标题：首页壳内四个 Tab 各只有一个 H1，标题文案即 Tab 名。
  const homeHtml = html.slice(html.indexOf('id="home-shell"'), html.indexOf('id="room-view"'));
  const titles = [...homeHtml.matchAll(/<h1[^>]*class="page-title"[^>]*>([^<]+)<\/h1>/g)].map(match => match[1]);
  assert.deepEqual(titles, ['现场', '课堂纪要', '课堂', '我的'], '每个 Tab 只有一个页面级标题，不叠旧标题');
  // 提问输入框只在现场房间；首页壳内不得出现。
  assert.doesNotMatch(homeHtml, /id="question-form"/, '首页壳内不得出现提问输入器');
  assert.match(html.slice(html.indexOf('id="room-view"')), /id="question-form"[\s\S]*<textarea id="question"/, '输入器位于全屏房间底部');
  // 课堂 Tab 三入口统一为同一组列表行，不再各自一张卡片。
  assert.match(homeHtml, /id="classwork-open" class="list-row entry-card"/, '随堂作业入口为列表行');
  assert.match(homeHtml, /id="learner-open" class="list-row entry-card"/, '学习生入口为列表行');
  assert.match(homeHtml, /id="admin-open" class="list-row entry-card"/, '发布作业卡入口为列表行');
  // 身份门不再把名单来源重复写两遍。
  const gateHtml = html.slice(html.indexOf('id="identity-sidebar"'));
  assert.equal((gateHtml.match(/名单由主持人从档案库导入/g) ?? []).length, 1, '登录门名单说明只出现一次');
  assert.doesNotMatch(gateHtml, /gate-card-note/, '移除登录门重复说明');
});

test('参与页：扫码首屏同步打开身份门，确认身份前互动壳不露出', () => {
  const boot = participantJs.slice(participantJs.lastIndexOf('syncRoom();'));
  assert.match(boot, /document\.body\.dataset\.identityGate = 'required';\s*openIdentity\(true\);\s*void refresh\(\);/,
    '扫码进来先同步展示身份门，再异步 join/state');
  assert.match(participantCss, /body\[data-identity-gate='required'\] \.app-shell,\s*body\[data-identity-gate='required'\] \.room-shell \{ visibility: hidden; \}/,
    '身份门未放行前隐藏互动首页与现场房间');
  assert.match(participantJs, /function gateIdentity\(source\)[\s\S]*?gateDoneScreen\.hidden = false;[\s\S]*?setTimeout\(releaseGate, 360\)/,
    '服务端已有身份时走门内「已确认身份」过渡再放行，不先闪互动界面');
  assert.match(participantJs, /function closeEntry\([\s\S]*?if \(identityDialog\.open\) identityDialog\.close\(\);/,
    '入口失效时关闭身份门显示提示');
});

test('参与页：首页/房间路由、键盘高度适配、我的页分组行与名单去重', () => {
  assert.match(participantJs, /function syncViewportHeight\(\)/, '用 visualViewport 同步可视高度');
  assert.match(participantJs, /const viewport = window\.visualViewport;/, '读取 visualViewport');
  assert.match(participantJs, /--app-height/, '可视高度写入 --app-height');
  assert.match(participantJs, /window\.visualViewport\.addEventListener\('resize', syncViewportHeight\)/, '键盘弹出/收起时更新高度');
  assert.match(participantJs, /function openRoom\(\)/, '进入现场房间');
  assert.match(participantJs, /window\.history\.pushState\(\{ \.\.\.\(window\.history\.state \|\| \{\}\), room: true \}/, '进入房间压入 history 状态，系统返回键可回首页');
  assert.ok(!/const history = document\.getElementById\('questions'\)/.test(participantJs), '页面元素变量不得遮蔽 window.history（否则丢 hash 兜底与房间返回键会崩溃）');
  assert.match(participantJs, /window\.history\.replaceState\(null, '', location\.pathname \+ location\.search \+ '#' \+ invite\)/, '缺 hash 时回填地址栏用 window.history');
  assert.match(participantJs, /window\.addEventListener\('popstate'/, 'popstate 回到首页');
  assert.match(participantJs, /document\.body\.dataset\.view = roomOpen \? 'room' : 'home'/, '首页与房间按 data-view 切换');
  assert.match(participantJs, /form\.hidden = !roomOpen \|\| \(!meeting && !draft\)/, '提问器只在现场房间显示');
  assert.match(participantJs, /function renderHomeLiveEntry\(\)/, '首页现场入口显示最新互动、时间与未读数');
  assert.match(participantJs, /function renderHomeBotPreview\(\)/, '首页展示鲁宝宝最新动态预览');
  assert.match(participantJs, /function renderMineEntries\(\)/, '我的页分组行与服务端权限同源');
  assert.match(participantJs, /mineClasswork\.addEventListener\('click'/, '我的页随堂作业行可打开抽屉');
  assert.match(participantJs, /mineLearner\.addEventListener\('click'/, '我的页学习生行可打开抽屉');
  assert.match(participantJs, /mineMinutes\.addEventListener\('click'/, '我的页纪要行切换到纪要 Tab');
  assert.match(participantJs, /function uniqueStudents\(/, '登录名单按身份防御性去重');
  assert.match(participantJs, /student\.name\.indexOf\(query\) !== -1 \|\| \(student\.className && student\.className\.indexOf\(query\) !== -1\)/, '名单搜索支持姓名与班级');
  assert.doesNotMatch(participantJs, /title\.textContent = topic \|\| '会议互动'/, '首页不再回写已删除的全局标题节点');
  assert.doesNotMatch(participantJs, /^\s*studentProfileFields\.hidden/m, '不得再无条件访问已删除的姓名班级字段');
  // 样式：壳高度跟随可视视口；房间独立；列表行触控高度 ≥44px；无重复卡片。
  assert.match(participantCss, /height: var\(--app-height, 100dvh\)/, '壳高度由 --app-height 驱动');
  assert.match(participantCss, /\.room-shell\s*\{/, '全屏房间独立样式');
  assert.match(participantCss, /\.list-row\s*\{[\s\S]*?min-height: 52px;/, '列表行触控高度 ≥44px');
  assert.match(participantCss, /\.page-title\s*\{[\s\S]*?font-size: 22px;/, '页面标题规范 22px');
  assert.match(participantCss, /\.identity-switch\s*\{[\s\S]*?min-height: 44px;/, '切换身份按钮触控高度 ≥44px');
});

// P4：举手提问——开关由服务端 live.raiseEnabled 门控，未确认身份先提示，举手计入排队位次并可放下。
test('参与页：举手按钮受开关与课间门控，未确认身份先提示，举手/放下以服务端队列为准', () => {
  assert.ok(htmlIds.has('raise-hand'), 'participant.html 必须含举手按钮 id="raise-hand"');
  assert.ok(htmlIds.has('raise-label'), 'participant.html 必须含举手位次标签 id="raise-label"');
  assert.ok(htmlIds.has('room-raise-bar'), 'participant.html 必须含房间举手人数条 id="room-raise-bar"');
  assert.match(html, /<button id="raise-hand"[^>]*aria-pressed="false"[^>]*aria-label="举手提问"[^>]*hidden>/,
    '举手按钮默认隐藏，带 aria-pressed 与无障碍名称');
  assert.match(html, /<p id="room-raise-bar" class="room-raise-bar" role="status" hidden>/,
    '举手人数条为 role="status" 且默认隐藏');
  assert.match(participantJs, /const enabled = connection === 'live' && !!meeting && liveData\?\.raiseEnabled === true;/,
    '举手入口只在现场连接且服务端开启时显示');
  assert.match(participantJs, /raiseButton\.disabled = meeting\?\.phase !== 'running' \|\| raisePending;/,
    '课间/结束或请求中禁用举手按钮');
  const toggleRaise = /async function toggleRaise\(\)[\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.match(toggleRaise, /if \(!\(profile\?\.name\?\.trim\(\) \|\| boundStudent\)\) \{\s*toast\('请先选择身份'\);/, '未确认身份先提示');
  assert.match(toggleRaise, /request\('raise', \{ raised: !current \}, \{ method: 'PUT' \}\)/, '举手用 PUT /api/participant/raise 幂等切换');
  assert.match(toggleRaise, /liveData = \{ \.\.\.liveData, raises: result\.raises \};/, '响应回显服务端队列');
  assert.match(toggleRaise, /error\.code === 'INTERACTION_PAUSED'/, '课间 409 单独处理并保留提示');
  assert.match(toggleRaise, /error\.code === 'INTERACTION_RAISE_DISABLED'/, '开关关闭 403 提示并刷新状态');
  assert.match(participantJs, /raiseButton\.addEventListener\('click', \(\) => void toggleRaise\(\)\)/, '绑定按钮点击');
  assert.match(participantJs, /raiseLabel\.textContent = raised \? '已举手 · 第 ' \+ \(index \+ 1\) \+ ' 位' : '';/, '展示本人排队位次');
  // 触控目标 ≥44px，选中态有明确颜色区分。
  assert.match(participantCss, /\.raise-hand\s*\{[\s\S]*?min-width: 44px;[\s\S]*?min-height: 44px;/, '举手按钮触控目标 ≥44px');
  assert.match(participantCss, /\.raise-hand\[data-raised='true'\]\s*\{[\s\S]*?background: var\(--blue\);/, '已举手态配色可辨');
});

test('参与页：发送按钮紧邻输入框、举手按钮在最右；自己的提问可点赞也可取消', () => {
  const composer = /<div class="composer-box">[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
  const inputAt = composer.indexOf('id="question"');
  const sendAt = composer.indexOf('id="send-question"');
  const raiseAt = composer.indexOf('id="raise-hand"');
  assert.ok(inputAt >= 0 && sendAt > inputAt && raiseAt > sendAt, '输入区顺序应为 输入框 → 发送 → 举手');

  const liveCard = /function liveCard\([\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.ok(liveCard.length > 0, '找不到 liveCard');
  assert.match(liveCard, /button\.className = 'feed-like'/, '所有提问（含自己的）都渲染可点的点赞按钮');
  assert.doesNotMatch(participantJs, /feed-like is-static/, '不再把本人提问渲染为静态计数');
  assert.doesNotMatch(participantCss, /\.feed-like\.is-static/, '已删除静态点赞样式');

  const voteLive = /async function voteLive\([\s\S]*?\n}/.exec(participantJs)?.[0] ?? '';
  assert.doesNotMatch(voteLive, /if \(!item \|\| item\.mine/, '点赞不再拦截自己的提问');
  assert.match(voteLive, /: item\.mine \? previousCount : Math\.max\(1, previousCount \+ \(nextVoted \? 1 : -1\)\);/,
    '自己的提问点赞/取消不重复虚增人数，他人点赞仍可增减');
  assert.match(voteLive, /const isReflection = item\.kind === 'reflection';/, '心得与提问共用点赞逻辑但计数口径分开');
  assert.match(voteLive, /isReflection\s*\?\s*Math\.max\(0, previousCount \+ \(nextVoted \? 1 : -1\)\)/,
    '心得按实际点赞人数增减，可以降到 0');
  assert.match(voteLive, /await request\('questions\/' \+ questionId \+ '\/vote', \{ voted: nextVoted \}\)/, '点赞/取消都走同一投票接口');
});

test('参与页：随堂作业支持多条作业卡、待提交徽标与新作业提醒', () => {
  for (const id of ['classwork-alert', 'classwork-alert-text', 'classwork-alert-open', 'classwork-alert-close',
    'classwork-assignments', 'classwork-assignment-list', 'classwork-open-badge', 'classwork-mine-value', 'tab-class-badge']) {
    assert.ok(htmlIds.has(id), `participant.html 缺少随堂作业多条/提醒节点 id="${id}"`);
  }
  assert.match(html, /id="classwork-alert"[^>]*role="status"[^>]*hidden>/, '新作业提醒默认隐藏且为 role=status');
  assert.match(html, /classwork-alert-title">有新作业待提交</, '提醒标题必须是「有新作业待提交」');
  assert.match(classworkJs, /if \(!seeded\) \{[\s\S]*?seeded = true;/, '首次同步只记已见，不为历史作业弹提醒');
  assert.match(classworkJs, /if \(bound && nextPhase === 'running' && unseen\.length\)/, '仅已绑定且上课中为新发布作业弹提醒');
  assert.match(classworkJs, /alertText\.textContent = fresh\.length > 1[\s\S]*?新作业已发布/, '多条新作业提醒如实说明条数');
  assert.match(classworkJs, /const pendingCount = \(\) => publications\.filter\(item => !submittedIds\.has\(item\.id\)\)\.length;/, '待提交数量按未提交题目计算');
  assert.match(classworkJs, /selectedId = defaultSelection\(publications\);/, '未选中时默认选第一条待提交作业');
  assert.match(classworkJs, /const nextPending = publications\.find\(item => !submittedIds\.has\(item\.id\)\);/, '提交后自动切到下一条待提交作业');
  assert.match(classworkJs, /openBadge\.textContent = String\(pendingTotal\)/, '随堂作业入口显示待提交数量徽标');
  assert.match(classworkJs, /classwork-assignment-card/, '抽屉内渲染可选中的作业卡');
  assert.match(adminJs, /result\?\.publications/, '管理员面板读取多条已发布作业');
  assert.match(adminJs, /publicationList\?\.addEventListener\('click'/, '管理员面板逐条撤回已发布作业');
  assert.match(participantCss, /\.classwork-alert\s*\{[\s\S]*?position:\s*fixed;/, '新作业提醒浮在页面顶部');
  assert.match(participantCss, /\.classwork-assignment-card\.is-selected\s*\{/, '选中的作业卡有明确选中态');
});

test('参与页：问卷调查入口、提醒与作答脚本和 HTML 节点对齐', () => {
  const qJs = readFileSync(new URL('./participant-questionnaire.js', import.meta.url), 'utf8');
  // 脚本按 id 取的全部节点都必须在 HTML 中存在（含课堂入口、我的页、桌速览、提醒条与抽屉）。
  const referenced = new Set([
    ...[...qJs.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)].map(match => match[1]),
    ...[...qJs.matchAll(/querySelector\([^)]*#([a-z0-9-]+)/gi)].map(match => match[1]),
  ]);
  for (const id of referenced) assert.ok(htmlIds.has(id), `participant.html 缺少问卷脚本引用的 id="${id}"`);
  for (const id of ['questionnaire-open', 'questionnaire-open-hint', 'questionnaire-open-badge',
    'questionnaire-alert', 'questionnaire-alert-text', 'questionnaire-alert-open', 'questionnaire-alert-close',
    'questionnaire-sidebar', 'questionnaire-body', 'questionnaire-status', 'mine-questionnaire',
    'questionnaire-mine-value', 'desk-ov-questionnaire-item', 'desk-ov-questionnaire-badge']) {
    assert.ok(htmlIds.has(id), `participant.html 缺少问卷节点 id="${id}"`);
  }
  assert.match(html, /id="questionnaire-alert"[^>]*role="status"[^>]*hidden>/, '新问卷提醒默认隐藏且为 role=status');
  assert.match(html, /class="classwork-alert-title">有新问卷待填写</, '提醒标题必须是「有新问卷待填写」');
  assert.match(participantJs, /setupQuestionnaire\(\{/, 'participant.js 必须挂载问卷模块');
  assert.match(participantJs, /questionnaireTrigger\.hidden = !qState \|\| \(qState\.bound === true && qState\.items\.length === 0\);/,
    '入口可见性：未绑定但有已发布问卷也显示（引导绑定），无问卷隐藏');
  assert.match(participantJs, /const total = \(classworkOn \? classworkTabPending : 0\) \+ \(questionnaireOn \? questionnaireTabPending : 0\);/,
    '课堂 Tab 角标合并随堂作业待提交数与问卷待填写数');
  assert.match(participantJs, /if \(go === 'questionnaire'\)[\s\S]{0,160}questionnaireTrigger\.click\(\);/, '桌速览问卷行复用课堂入口');
  assert.match(qJs, /if \(!seeded\) \{[\s\S]*?if \(bound\) \{[\s\S]*?seeded = true;[\s\S]*?\}/,
    '首次绑定前的未绑定快照不能记已见，否则绑定后会对已有旧问卷误弹提醒');
  assert.match(qJs, /alertIds\.every\(id => !items\.some\(item => item\.id === id && !submittedIds\.has\(item\.id\)\)\)\) hideAlert\(\);/,
    '提醒条上的问卷被撤回或提交后立即收起');
  assert.match(qJs, /if \(footerText && !detail\.submitted && phase !== 'ended'\) \{/, '只读回显页脚（已提交，不可修改 / 课程已结束）不得被进度文案覆盖');
  assert.match(qJs, /if \(phase === 'paused'\) \{\s*setSubmitFailure\('课间休息中，上课后再提交；作答已保留。'\);/, '课间提交保留草稿并提示');
  assert.match(qJs, /const draftPrefix = 'mylubaobao\.questionnaire\.draft\.'/, '草稿按问卷 id 作前缀存本机 localStorage');
  assert.match(qJs, /writeDraftRaw\(detail\.id, draftPayload\(\)\)/, '输入时把当前作答写入本机草稿');
  assert.match(qJs, /data-invalid="true"/, '必答缺失在题目上标记 data-invalid');
  assert.match(participantCss, /\.pq-panel--form\s*\{[\s\S]*?display:\s*flex;[\s\S]*?overflow:\s*hidden;/, '作答表单固定头尾布局，不再用 sticky 覆盖内容');
  assert.match(participantCss, /\.pq-scroll\s*\{[\s\S]*?overflow-y:\s*auto;/, '仅中间题目区独立滚动');
  assert.doesNotMatch(participantCss, /\.pq-progress\s*\{[\s\S]*?position:\s*sticky;/, '作答进度不得吸顶覆盖内容');
  assert.doesNotMatch(participantCss, /\.pq-footer\s*\{[\s\S]*?position:\s*sticky;/, '提交栏不得吸底覆盖内容');
  assert.match(qJs, /const scroll = make\('div', 'pq-scroll'\);/, '题目内容放进独立滚动区');
});
