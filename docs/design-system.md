# mylubaobao 设计系统

更新：2026-12-28。令牌定义唯一来源：`src/styles/tokens.css`；本文说明用法与约束，不另复制一套值。旧别名（`--bg/--rail/--soft/--ink/--muted/--accent/--selected/--inverse/--control-border`）已删除，禁止重新引入。

## 1. 原则

- 黑白灰骨架 + 单一蓝色强调；蓝色只用于可点、已选、进行中；红色只用于删除与错误。
- 无渐变（仅入口页背景允许极淡的蓝色氛围光晕）、无多余边框、无 emoji 图标；图标使用统一线性图标集（`src/components/ui/icon.tsx`）。
- 文字只用于内容、操作、必要状态和错误恢复；不写口号与无意义说明（Avoid unnecessary secondary labels and descriptions）。
- 同一操作在控台、讲台、手机、语音中调用同一动作；共用组件只维护一份（`src/components/ui`、`src/components/layout`）。
- 所有可点击控件都有结果或明确不可用原因；颜色不是状态的唯一表达。

## 2. 语义令牌（工作台，随主题切换）

| 组 | 令牌 | 用途 |
| --- | --- | --- |
| 页面 | `--page` `--surface` `--surface-2` `--surface-3` | 页面底 / 卡片顶栏 / 次级底 / 三级底 |
| 线 | `--line` `--line-2` `--ctrl` | 分隔线 / 浅分隔 / 控件边框 |
| 文字 | `--t1` `--t2` `--t3` | 主 / 次 / 辅助文字 |
| 强调 | `--blue` `--blue-h` `--blue-a` `--blue-text` `--blue-soft` `--blue-line` `--on-blue` `--ring` | 主按钮、选中、链接、焦点环 |
| 危险 | `--danger` `--danger-soft` `--danger-line` | 仅删除与错误 |
| 阴影 | `--shadow-pop` `--shadow` `--scrim` | 浮层 / 阴影色 / 遮罩 |
| 舞台 | `--stage` `--on-stage` `--on-stage-3` | 控台监看舞台底与文字（两主题各自取值） |

明暗主题：`:root` 为浅色，`:root[data-theme='dark']` 覆盖语义色；业务样式一律引用语义变量，禁止写 hex/rgba（tokens 定义除外）。

## 3. 画布纸面色板（不随主题反转）

演示画布固定按浅色纸面渲染，保证投屏输出一致。`meeting-page.css` 的 `.meeting-canvas` 把通用语义变量局部映射到纸面色板，画布内部组件不感知主题：

| 纸面令牌 | 值（含义） | 映射 |
| --- | --- | --- |
| `--paper` | `#fff` | `--surface` |
| `--paper-2` / `--paper-3` | `#f7f8fa` / `#f0f2f5` | `--surface-2/3` |
| `--paper-line` / `--paper-line-2` | `#e5e7eb` / `#eef0f3` | `--line` / `--line-2` |
| `--paper-ink` / `-2` / `-3` | `#1d2129` / `#4e5969` / `#667085` | `--t1/2/3` |
| `--paper-ctrl` | `#858c99` | `--ctrl` |
| `--paper-blue` / `--paper-blue-soft` / `--paper-on-blue` | `#2563eb` / `#eaf2ff` / `#fff` | `--blue` / `--blue-soft` / `--on-blue` |
| `--paper-danger` | `#d92d20` | `--danger` |
| `--paper-shadow` | `rgba(16,24,40,.16)` | `--shadow` |

画布内阴影、分隔线、拖拽测量气泡统一走纸面变量（`var(--paper-line)`、`var(--paper-shadow)`、`canvasShadow`），不再传 hex。文字颜色默认取纸面墨色。`--canvas-bg` 仅由用户画布底色配置覆盖。

## 4. 字体与排版

- 全站字体栈 `--sans`: `"Inter", "Noto Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", sans-serif`；等宽 `--mono`。
- Inter 与 Noto Sans SC 以子集 woff2 内置于 `public/fonts/`，`fonts.css` 声明 101 条 `@font-face`（`100 900` 可变字重，`font-display: swap`），离线/跨系统一致。新增字重不加载新文件。
- 字体阶梯（工作台）：title 24/32、page 18/26、section 15/22、body 14/22、reading 15/24、control 13/20、small 12/18；数字 `tabular-nums`。
- 演示画布内文字字号由模块样式决定（默认正文 36/500、标题 64、字幕 44），并随统一文字样式调整；**节点内字号固定默认值，不随画布缩放变化**；提示词/文本区域自适应高度，不被缩放锁死。

## 5. 圆角、间距与尺寸

- 圆角阶梯 `--r-xs 4` → `--r-sm 6` → `--r-md 8` → `--r-lg 12` → `--r-xl 16` → `--r-2xl 20` → `--r-full`；同心圆公式：子圆角 = 父圆角 − 间距。
- 常用别名：`--radius-control: 8px`、`--radius-card: 12px`、`--radius-composer: 16px`。
- 间距 `--space-1..6` = 4/8/12/16/24/32；控件高 `--control-height: 34px`；侧栏 `--rail-width: 72px`；分类栏 `--category-width: 172px`。
- 一屏一个实心蓝主按钮。按钮/输入 8px 圆角，卡片 12px，浮层 16px。
- 动效令牌（`tokens.css`，全端共用）：`--motion-fast: 120ms`（按下/计数/小反馈）、`--motion-base: 200ms`（列表入场、Tab 切换、状态切换）、`--motion-slow: 280ms`（抽屉/展开层/加入成功）；缓动 `--ease-standard: cubic-bezier(0.22, 0.8, 0.28, 1)`。只动 `opacity / transform`，退场更短；列表 stagger ≤6 条、每条 20–35ms；`prefers-reduced-motion: reduce` 下所有新动效直接呈现终态。

## 6. 三端一致性与专属约束

- **共享**：工作台、讲台、手机参与页共用 `tokens.css`（手机参与页经 `/participant.css` 引入并共享同一语义变量），同一线性图标语言、同一圆角/间距阶梯、同一字体栈。手机端只允许调整有意设计的紧凑字号阶梯（`participant.css` 内 `--font-size-*` 局部覆盖），不再自定义品牌色。
- **发言人头像**：`public/avatars/` 固定 18 张透明背景 3D 软胶质感头像（鲁宝宝为蓝色熊耳小机器人，8 位学生各有独立造型，128/256 两档）；讲台、画布、手机、控台统一走 `SpeakerAvatar`，不再用首字圆片或拟态图标。学生头像按稳定键（学生 id / 参与者 id）哈希分配，跨端跨会议一致；未绑定或旧数据按姓名哈希兜底。
- **身份入口与账号菜单**：左下角 36px 圆形头像/首字 + 角色标签，点开为与明暗主题一致的账号浮层（身份、修改密码、退出登录）；教务组菜单只留身份与退出登录。
- **档案库卡片流**：删除按钮在卡片右上角（时间右侧），当前课程禁用并给出「本场结束后可删除」；删除确认弹窗沿用同一 `ArchiveDialog` 语言（红色确认按钮只用于删除）。
- **纪要实时草稿与诊断行**：控台纪要模块设置内一行轻量文本（已捕获字数 · 已整理段数 · 未覆盖字数 · 下次更新/检查或原因），沿用 `--t2` 次级文字与既有状态色，不新增卡片/边框；下方纠错诊断行 `.minutes-diagnostics-correction` 同语言显示「字幕纠错：已纠 N · 超时 N · 被拦 N（· 队列丢弃 N）」。画布实时纪要草稿卡 `.mph-draft` 沿用阶段排版：新增「实时整理」小标签 `.mph-draft-tag`、更新时间 `.mph-draft-age`（刚刚更新 / N 秒前更新 / 更新中…）；`PendingRow` `.mph-pending` 无草稿时「正在整理刚才的讲解…」、有草稿时「正在更新本段要点…」，用 `--t2` + 三点动效，只在请求在途时显示，不遮挡已有内容；空态 `.mph-empty` 由 `minutesEmptyText` 生成：无字幕「开始讲课后自动整理」、请求在途「正在整理刚才的讲解…」、`openChars>0`「已记录 N 字，还有 M 字待整理」、`openChars=0`「已记录 N 字，暂未发现可记入纪要的内容」（只有请求在途才显示「正在整理」）。状态透出 `MinutesView.liveStatus`（`state: idle|drafting|finalizing|retrying|error`，含 `lastError / captionChars / openChars / retryAt`）：过程状态（未识别新字幕 / 整理重试 / 暂时失败）在空态或草稿下方显示一行 `.mph-warn`（2026-12-29 调整：`color: var(--t3)` 浅灰状态文字 + `::before` 小圆点，`role="status"`，不再整行标红；仅 `data-tone="retrying"` 圆点做轻微呼吸、`prefers-reduced-motion` 停用；文案「已 N 秒未识别到新字幕，请检查麦克风或语音识别」/「整理暂时失败，正在自动重试：原因」/「整理暂时失败：原因」）；`.mph-empty` 与 `.minutes-empty`（「课堂纪要正在生成中…」）同用 `--t3` 浅灰、低对比不焦虑；失败不再伪造「课堂记录」阶段，结束态零阶段由整场兜底总结补齐。前端会话轮询除比较 `text/revision` 外也比较 `minutesView` 的 JSON，保证没有新字幕时草稿刷新、失败/重试状态也能自动上屏。
- **讲台无弹窗、无悬浮气泡与设置引导**：讲台内不得出现 `<dialog>`、`role="dialog"`、`aria-modal`、全屏遮罩，也不渲染任何悬浮提示气泡（`.stage-wake-status`、`.stage-voice-status`、`.stage-error`、`.stage-wait` 已删除）；设置面板 `.stage-dialog` 为普通容器，设备面板 `role="region"`。讲台引导 `.stage-guide-dock` 为**居中**卡片（`position:absolute`、`left:50%`、`top:50%`、`translate(-50%, -50%)`、宽 `min(420px, 100vw - 32px)`、`pointer-events:none`，内层 `.stage-guide` 白底 `--r-xl` 可交互，无遮罩、不拦截画布）；2026-12-29 重做卡片结构：头部 40px 浅蓝圆角图标 `.stage-guide-icon`（mic/expand）+ 步骤眉题 `.stage-guide-step`「第 N 步，共 2 步」+ 标题 `.stage-guide-title`（17px/600）+ 两段进度条 `.stage-guide-progress i`；第 1 步含说明 `.stage-guide-note`、字段标签 `.stage-guide-label`、整行「选择麦克风」或整行下拉 + 38px 刷新图标按钮 `.stage-guide-refresh`、浅灰设备状态行 `.stage-guide-status`（`.stage-guide-status > i` 圆点，选中蓝点）；第 2 步含 `F` / `Esc` 快捷键提示 `.stage-guide-keys kbd`；操作区 `.stage-guide-links` 左置文字链（稍后设置 / 返回上一步 / 暂不全屏，`.stage-guide-link`）右置主按钮；仅真实错误用 `.stage-guide-error`（`--danger`）。录音/字幕状态只在 `M` 面板 `.stage-panel-status`（`.stage-panel-status-text` 次级文字，`data-kind="warn"` 变 `--danger`，右侧 `.stage-panel-status-actions` 放「重试 / 选择麦克风」小按钮）；`M` 面板内 `.stage-wake-settings`（一行只读 `.stage-wake-readonly` + `.stage-wake-confirm` 复选框，默认关）；控台 `.admin-voice-status` 为一行只读状态（`--surface-2` 底、8px 圆角、padding 6px 10px，`answered/error` 变边框色，`.admin-voice-label` 次级标签 + `.admin-voice-text`）。
- **现场同学（在线同学 + 举手发言合并的画布模块，两行版）**：普通画布节点（`presence-board.tsx/.css`），由控台「现场 → 模块显示」一个开关控制（默认关闭），旧布局的 `raise` / `online` 读取时自动合并为 `presence`；默认矩形 display `[1310, 850, 548, 190]`、mobile `[60, 1770, 960, 130]`，节点选项 `presenceLayout: 'two-row'`（旧快照无该标记且高度 <150 时一次性增高到底边不动的 190/130 并写入标记，幂等；带标记后不覆盖用户尺寸）。节点内 `.presence-board` 绝对铺满、flex 列、`font-size: var(--board-text)`；标题行 `.presence-board-head`：`.presence-board-title`（人形图标 +「现场同学」）+ `.presence-board-count`（「在线 N」，有人举手时 `.presence-board-raise-count` 蓝色手形 +「举手 M」）+ 失败提示 `.presence-board-warn`；正文 `.presence-board-body`（`position:relative; padding-inline:.08em; overflow:hidden`）内 `.presence-rows`（`font-size: calc(var(--board-text) * var(--pp-scale, 1))`，JS 按 `body.clientHeight - 2` 与两行行高预算算 `--pp-scale = min(1, available / (naturalEm * base))`，两行 <0.5 时隐藏在线行、单行下限 0.3）上下两行 `.presence-row`（`data-two-rows`）：**上方举手行 `.presence-row-raised` 平铺**（`column-gap: .36em`、`.presence-row-list-raised` 不叠放、`.presence-item` 内边距 `.38em .42em .34em`），**下方在线行 `.presence-row-online` 叠放**（`--pp-size: 3.05em`、`--pp-pitch: 2.5em`、`padding-inline: calc((var(--pp-size) - var(--pp-pitch)) / 2 + .34em)` 兜住首尾头像越界）；每行各自带隐藏量尺 `.presence-row-measure`（0 尺寸 `overflow:hidden`，不撑滚动宽度）实测装入数量，放不下的末尾 `.presence-item-more`（`.presence-avatar-more` 虚线圈 `+N` +「其余 N 人」，`min-width: calc(var(--pp-size) + .7em)`，字号 `.82em`）；头像列宽居中叠放、白描边 `box-shadow: 0 0 0 .12em var(--surface)`，下方 `.presence-name` 字号 `.72em` 跟随行缩放（不使用绝对 px）居中截断；举手态 `.presence-item[data-raised]`：头像上浮 `translateY(-.24em)` + `--blue` 光环 + `presence-pop` 入场（60% `translateY(-.3em) scale(1.04)`）+ `::after` 波纹 `presence-ripple`（最大 `scale(1.12)`）、右下 `.presence-hand-badge`（蓝底白手形 `presence-hand-wave` 2.4s 摆动）、姓名 `--blue-text` 加粗，`z-index:3`；`prefers-reduced-motion` 停全部动画并隐藏波纹；空态 `.presence-board-empty`。互动墙三档头部不再有在场胶囊（`PresenceHead` 与 `.wall-presence*` 已删除），只留「现场互动」标题与总数。手机房间 `.raise-hand` 仍为 44×44 圆形按钮（默认 `--surface` 底 + `--line` 边，`data-raised='true'` 展开为 `--blue` 底白字胶囊「已举手 · 第 N 位」，`aria-pressed` 同步）；`#room-raise-bar` 内化到 `.room-bar` 标题行右侧（`margin-left:auto`、`--blue-soft` 底 + `--blue-text`、12px 胶囊、`white-space:nowrap`、无举手 `hidden`），不再占整行；控台保留举手队列；举手不另设启用开关（默认能力），画布展示与否由「模块显示 → 现场同学」控制。
- **已删除的旧样式（不再恢复）**：`.bot-voice-control` / `.bot-voice-button` / `.bot-voice-status`（语音指挥按钮）、`.bot-speech-overlay` / `.bot-speech-card`（鲁宝宝上屏浮层）、`.wall-raises*` / `.wall-raise-*`（举手条带）、`.online-*`（独立在线同学头像墙）、`.feed-like.is-static`（本人提问的静态点赞计数，已改为可点赞/取消）、`.wall-presence*` / `.wall-presence-chip` / `.wall-presence-avatar` / `.wall-presence-more`（互动墙在场栏，已拆为独立画布模块 `presence-board`）、`.mph-label` / `.mph-earlier`（课堂纪要「本堂脉络」「更早 N 个阶段」说明文字）、`.stage-guide-scrim`（讲台引导遮罩）、`.stage-bot-voice`、`.stage-wake-status` / `.stage-wake-dot` / `.stage-wake-text` / `@keyframes stage-wake-pulse`（讲台语音唤醒气泡）、`.stage-voice-status*` / `.stage-error`（讲台语音状态条与错误条）、`.stage-wait`（讲台等待上课文案）、`.presence-row` / `.presence-row-no` / `.presence-row-avatar` / `.presence-row-name` / `.presence-board-more`（旧名单行式在场展示，已改为叠放头像队列 + `+N`）、`.presence-board-list` / `.presence-board-measure`（旧单行平铺列表与量尺，已改为 `.presence-row-*` 两行版）。控台举手列表「让鲁宝宝回答」保留为小号次按钮 `.admin-raise-answer`（30px 高，不挤压姓名）。
- **工作台（控台/档案库）**：页面底 + 白卡片、左图标栏（72px，底部主题切换 + 身份入口）、控件统一 34px；档案库用「左分类 172px + 右内容」并全屏铺满（不限宽，右侧不留白），分类为课堂记录 / 常驻人员 / 学生档案 / 课堂作业 / 学习生；原独立人员页已并入档案库「常驻人员」，不再单列。
- **控台导播台**：中栏固定「监看条 → 讲台画布 → 课件预览条」三段，预览条贴在画布下方横向滚动；右栏「现场/互动/作业」标签页，树状分组用统一标题与间距，不用抽屉。
- **演示画布**：固定纸面色板；无圆角卡片堆叠，模块直接坐在纸面上；选中框/参考线/把手为蓝色系，深色舞台只出现在画布外。
- **讲台**：始终铺满视口，无侧栏无浏览器控件；控台「模块显示」不再列出已下线的「实时字幕」（`captions`）、「互动弹幕」（`danmaku`）与「实时互动数据」（`data`）三个画布模块（`retiredDisplayModuleIds`：大屏读取时强制关闭、画布不渲染、排版方案不启用；节点数据保留兼容旧契约，手机字幕开关仍读 `mobile.captions`；`data` 原 `interaction-chart.tsx` 已删除，检查器/画布 `case 'data'` 返回空）；未配置时显示分步引导（选择麦克风 → 进入全屏，居中卡片 `.stage-guide-dock`、`role="region"`、无遮罩非弹窗；仅在无麦克风记忆且未走过引导时自动出现），全屏隐藏光标；讲台内不出现任何弹窗/浮层/悬浮提示气泡（`.stage-dialog` 为普通容器，设备面板 `role="region"`，录音/字幕状态只在 `M` 面板），在线同学与举手发言合并为「现场同学」画布模块（`presence-board`，两行版：上举手平铺、下在线叠放，`presenceLayout: 'two-row'`）；课间叠「课间休息 + 倒计时」浮层。互动墙为纸面统一聊天流：顶部「高频问题」条（`.wall-hot`，序号 01/02… + 头像 + 单行正文 + 置顶标记 + 右侧「N 人关注」或「鲁宝宝提问」，置顶优先、最多 8 条，`window` 档 4 条，`tight` 档不显示），下方为最近 120 条学生与鲁宝宝独立发言按时间合并的聊天流（姓名浅灰小胶囊 + 正文；鲁宝宝蓝底姓名胶囊 + 类型标签：小结实心蓝、观点 `.wall-tag-opinion` 浅蓝底蓝字、提问 `.wall-tag-question` 中性浅底、欢迎 `.wall-tag-welcome` 同观点浅蓝底蓝字，`@提问人` 蓝字；头部只留「现场互动」与总数，不再有举手/在线胶囊，不再用高频/心得/鲁宝宝三栏分区）；鲁宝宝主动提问同时出现在高频条与聊天流，置顶/隐藏由控台控制；弹幕系统消息标「鲁宝宝」；课堂纪要去掉「本堂脉络 / 更早阶段」说明文字与展开按钮，直接按阶段排版（课中不再有展开层），成文总结保持纸面杂志层级；课中已有阶段时末尾与结束收口待导语时标题区各显示一行轻量「正在整理…」状态（三点动效，沿用 `--t2` 次级文字，不新增卡片/边框）。手机现场流为无分割线的聊天气泡（别人靠左浅灰、我的靠右蓝底白字，每条都有发言人头像，姓名胶囊同讲台语言，鲁宝宝独立发言）。
**课堂作业多条与提醒**：手机端新作业提醒条 `#classwork-alert` 固定在页面顶部（`--surface` 底、蓝色左边线或浅蓝底 + 主文案「有新作业待提交」+ 题目副文案 + 蓝色文字按钮「去提交」+ 右上关闭，15 秒自动收起）；待提交数量徽标沿用既有蓝色胶囊（Tab / 列表行右侧），全部提交后隐藏；作业抽屉内每道题一张 `button.classwork-assignment-card`（1px `--line` 边、12px 圆角、`--surface` 底；选中态蓝色描边 + 浅蓝底，已提交态次级文字与「已提交」标签，未提交「待提交」蓝色标签；标题 15px 半粗、要求 13px `--t2`）。控台与管理员手机抽屉的已发布列表 `.classwork-published-list` / `#admin-publication-list` 为纵向列表行（题目 + 要求摘要 + 逐条「撤回」文字按钮）。讲台结束页右栏卡片流：`.paused-classwork-list` 多列网格（列宽 `minmax(min(100%, 13.5em), 1fr)`），每卡 `button.classwork-card` 白底纸面感（`--surface`、1px `--line`、12px 圆角、内边距统一），头部为 28px `SpeakerAvatar` 真实头像 + 加粗姓名 + 班级/时间次级文字，中部蓝色小标题题目 + 正文（最多多行可读，不裁切），底部脚注一行两端对齐（份数 + 提问/心得计数，`--t3` 11–12px）；详情弹层 `classwork-detail` 沿用 `--surface` 面板 + 16px 圆角，头部 24px 头像与姓名，分节标题 `--t2`，条目为轻分隔线 + 原文。
- **手机参与页（企业级课堂 App 壳）**：身份门为会议刊头（主题 + 主讲 + 状态胶囊）+ 姓名匹配列表行（真实头像 + 姓名 + 班级，同名才标「同名」）；进入后为 4 Tab 首页壳（无全局顶栏/品牌行/直播徽标，异常才出轻横幅），页面标题用统一 `.page-head`；底部 Tab 56px、22px 线性图标、选中蓝字 + 顶部 2px 蓝条。**现场首页**为标题 + 副标题（主题 · 主讲）+「现场互动」入口行（44px 图标、摘要、时间、未读胶囊）+ 鲁宝宝预览（`group-label` + 最多 3 条标签摘要行）。**现场房间**（`.room-shell`，`height: var(--app-height, 100dvh)`）只有顶栏（返回 + 标题）与内容区、输入框仅在房间内，无 Tab 栏；聊天气泡同讲台语言（别人浅灰 `#f0f2f5` 靠左、我的蓝底白字靠右，每条带发言人头像与姓名小胶囊；鲁宝宝蓝底姓名胶囊 + 标签：小结淡蓝气泡实色蓝标、观点/提问用 `.wall-tag-opinion` / `.wall-tag-question` 同款色系、`feed-tag-time` 为 `mm:ss` 次级时间）；消息气泡下方输入区 44px 热区，顺序为 输入框 → 发送按钮 → 举手按钮（举手在最右，已举手胶囊仍在最右）；自己的提问同样显示可点的心形点赞按钮（可赞可取消，无 `.is-static` 静态计数）。**我的**与**课堂**统一用分组设计：`.identity-card`（56px 头像 + 姓名一次 + 状态 + 动作词）+ `.group-label` + `.list-rows` / `.list-row`（最小 48px、左图标、标题 + 一行说明、右值/chevron，无卡片套卡片）。所有人物头像为 `/avatars/` 图片（首字仅加载失败兜底）。**我的发言收纳**位于「我的」页「本场」列表行下方：`.group-label`「我的发言」+ `.mine-message-list` 单列轻描边圆角卡（`.mine-message` 1px `--line` 边、12px 圆角、`--surface` 底），卡内 `.mine-message-meta` 行为 `.mine-message-tag`「提问」`--blue-soft`/`--blue-text` 或「随堂心得」`--surface-3`/`--t2` 胶囊（11.5px）+ `time` 时间（11.5px `--t3`），下方 `.mine-message-text` 14.5px/1.6 `--t1` 原文可换行；无发言时显示 `.mine-messages-empty` 空态。手机纪要阶段沿用 `.minutes-phases / .minutes-phase-*` 既有排版（与大屏同源阶段），状态行 `.minutes-state.done` 停掉转圈并显示「已更新 · 刚刚」。面板抽屉底部上滑（16px 顶圆角，≤88dvh），Toast 位于输入区上方；暗色跟随系统且页面底色跟随 `--page`；动效遵守 `--motion-*` 与 `prefers-reduced-motion`。

## 7. 组件与状态

- 共用组件：`ui/controls.tsx`（Button/Input 等）、`ui/dialog.tsx`+`dialog.css`、`ui/drawer.tsx`、`ui/tabs.tsx`、`ui/icon.tsx`、`layout/sidebar.tsx`、`layout/resizable-pane.tsx`。
- 状态表达：文本 + 颜色/图标双通道；空态用一句说明而不是占位插画；加载用现有 spinner 类；错误就地显示原因与重试。
- 焦点可见：统一 `--ring`；全屏/弹窗/抽屉有明确返回路径（`Esc` 或关闭按钮）。
- 所有图标按钮必须有 `aria-label`、键盘可达、有 tooltip。

## 8. 样式纪律

- 新样式优先复用语义令牌与现有类；不新建与旧别名重复的变量。
- 硬编码色值仅允许出现在：`tokens.css` 的令牌定义、真实数据默认值（`layout.ts`/`layout-tools.ts`/`scheme-seeds.ts` 的画布默认色）、生成图像（二维码 SVG、PDF/Word 适配器绘制色）、登录页内联关键色（与令牌同值）。
- 已清理的死类/死 keyframes 不再恢复；新增样式需有实际使用点。

## 9. 入口页（2026-12-31 改版）

> 注：2026-12-31 13:21 起，入口首屏按「只用专属形象」定稿为居中单卡三行（见 §11 末条）；本节双栏宠物 / 点阵版为早先版本记录。**当晚已按 `docs/proposals/ui-final/` 全应用最终方案落地（见 §12），§9 的居中单卡与 `lubao-pet`/`entry-backdrop` 均已删除，以 §12 为准。**

- **范围**：`src/features/auth/identity-entry.tsx`（未登录首屏 + 加载骨架）、`lubao-pet.tsx`、`entry-backdrop.tsx`、`admin-login.tsx` / `stage-pairing.tsx` / `student-entry.tsx`（单卡表单），样式集中在 `admin-login.css`。
- **首屏构图**：左右双栏整组居中（水平 + 垂直），组宽 `min(760px, 100% - 96px)`；左列鲁宝宝 `clamp(146px, 16.5vw, 200px)`，右列胶囊 `clamp(280px, 30vw, 340px)`，列间距 `clamp(32px, 4vw, 56px)`，两列垂直中心对齐。左上仅小字标（22px 蓝色圆角方标 + mylubaobao）。删除旧同心环、径向渐变与 `--entry-glow*` / `--entry-ring` 令牌。
- **鲁宝宝宠物（`lubao-pet.tsx`）**：分层 SVG（阴影 / 身体 / 头 / 耳 / 兜帽 / 脸 / 腮红 / 眉 / 眼白 / 瞳孔组 / 眼睑 / 鼻 / 嘴 / 针织帽 + 顶球 + 罗纹），色板 `--pet-*` 定义在 `.entry`，固定不随主题反转。CSS 变量 `--hx/--hy`（头 translate ±6/5px + rotate ±7°）、`--px/--py`（瞳孔 ±3.5px）、`--blink`（眼睑闭合 + 眼组 scaleY）由 rAF + lerp 0.12 逐帧写入：鼠标归一化到 ±1 跟随；悬停/聚焦第 N 枚胶囊时按该胶囊 `gaze` 转头；离开窗口回正；空闲 2.8–6s 随机眨眼 150ms；身体呼吸 `scale 1 → 1.012` 4.6s。`prefers-reduced-motion` 下不启动 rAF，变量清零。
- **身份胶囊**：三枚竖排、同宽，高 `--pill-h: clamp(52px, 6.4vh, 60px)`、间距 12px、`--r-full` 全圆角、白底 `--surface` + 1px `--line` + 轻投影；左侧 18px 单色线性图标（无方底色块）、16px/600 功能词、右端 36px 圆形箭头气泡（`--blue-soft` / `--blue-text`）。`sub` 以 `.sr-only` 放进按钮作为读屏补充描述，不再用 `title` 悬浮提示。
- **状态**：悬停 / `focus-visible` → 整枚 `--blue` 反白、上浮 2px、箭头气泡反色并右移 2px，其余两枚降为 55% 透明度；按下 `scale(.97)`；焦点环 2px `--blue` offset 3px；返回恢复焦点时 `is-restored` 1.6s 淡出蓝环。
- **引导箭头**：`.entry-guide` 绝对定位于胶囊列左侧（宽 50px、高 = 胶囊高），手绘细曲线 + `marker-end` 箭头，`--target`（0/1/2）驱动 `translateY(calc(target × (pill-h + gap)))` 平滑滑向当前目标胶囊；`.entry-guide-float` ±3px / 2.8s 慢浮；无文字标签、`aria-hidden`。窄屏隐藏，改为宠物与胶囊之间的向下箭头 `.entry-guide-down`。
- **动态背景（`entry-backdrop.tsx`）**：单 canvas，24px 点阵、`--t3` 35% 透明度、sin 漂移 ±5px；指针 100px 半径内点放大至 1.9× 并插值染 `--blue`；DPR ≤ 2；`visibilitychange` 暂停；`data-theme` MutationObserver 重取色；`prefers-reduced-motion` 只画静态一帧。
- **骨架**：`EntryLoading` 复用同构布局（品牌标 + 动态点阵 + 宠物占位 + 3 条胶囊占位脉冲），`main.tsx` 会话加载期间显示，避免布局跳动；学生页加载用两行 `.admin-login-skeleton` + `role="status"`。
- **键盘与焦点**：Tab 进入胶囊组，↑↓ 循环移动，Home/End 首尾，Enter 进入；`main.tsx` 记录上次选择，返回首屏时自动聚焦该胶囊并高亮 1.6s；校验失败把焦点移回对应输入框。
- **表单页**：卡片入场淡入 240ms；返回 `.admin-login-back` 的 `::before` 左箭头 hover 左移；表单 `noValidate`，提交按钮不预禁用（仅请求在途禁用 + spinner + `aria-busy`），点击后就地校验；错误 `.admin-login-error` 抖 220ms 且 `id` 与输入框 `aria-invalid` / `aria-describedby` 关联；密码可见按钮带 `aria-pressed`；成功后按钮短暂显示「已进入」160ms 再切页。
- **窄屏 <768px**：上下堆叠居中（宠物 104px 在上、胶囊通栏 `min(320px, 100%)`、间距 24px、向下引导箭头）；320 / 375 / 414 / 768 / 1024 / 1440 实测无横向溢出。

## 10. 问卷调查（2026-12-31）

- **范围**：控台 `admin-page.css` 末尾 `.q-*` 与 `.admin-work-scope/.admin-work-tabs`（约 700 行）；手机端 `participant.css` 末尾 `.questionnaire-alert` / `.pq-*`（约 400 行）。全部使用既有语义令牌，不新增颜色变量、无硬编码色值。
- **控台入口**：作业视图顶部「随堂作业 / 问卷调查」整行分段（与全站 `Segmented` 同构；选中 `--blue-soft` 底 + `--blue-text` 字），不设开关；面板标题与副行同既有 `admin-subhead` / `meeting-hint`，主按钮 `Button variant="primary" icon="spark"`「AI 代写问卷」+ 文字按钮「手动新建」；列表行无外框（标题 + 状态副行 + 行内文字按钮「查看数据」「撤回」`--danger`），行高 44px 触达；撤回后标题与副行降为 `--t2/--t3`，只保留「查看数据」。
- **弹层**：`Dialog` 新增 `className`；`.ui-dialog.q-dialog` 560px（AI 代写）、`.q-dialog-editor` 720px（编辑问卷）、`.q-dialog-results` 880px（结果）；窄屏 ≤650px 改单列、按钮与选项行加高至 44px。表单统一 `.q-field`（标签 + 计数 `n / max` 右对齐 `--t3`）、`.q-stepper`（− 数值 + 三连按钮）、`.q-chips/.q-chip[aria-pressed='true']`（蓝软底蓝字）、`.q-form-error`（`--danger-soft` 底 + `--danger` 字，列出全部错误）；就地校验 `.q-field-error` 与 `[aria-invalid="true"]` `--danger` 描边。
- **编辑器**：每题一张 `.q-editor-question`（1px `--line` + `--r-lg`），顶部 `.q-editor-question-head`（序号圆片 + 题型下拉 + 必答拨动 + 上移/下移/删除图标按钮）；选项行 `.q-option-row` 左侧圆形/方形标记 `.q-option-mark`、输入框、删除；评分题为左右端点标签 + 1–5 静态节点；底部 `.q-editor-add`「＋ 添加题目」+ 计数「n / 12 题」；AI 草稿顶部 `.q-draft-hint`（蓝软底提示可修改）+ `.q-ai-meta`（模型名 · 用时）。
- **结果**：头部标题 + `已发布/已撤回 · 已回收 N 份 · 名单 M 人 · 平均用时`（`--t2`、等宽数字）+「导出 Excel」次按钮；分段 `题目统计 / 提交名单`；每题 `.q-stat` 之间 1px `--line-soft`；条形图 `.q-bar-row` 三列 `minmax(72px, 30%) / 1fr / 96px`（标签 `--t1`、轨道 8px `--surface-3` 全圆角、填充 `--blue`、数值右对齐 `--t2` 等宽数字）；评分题 `.q-scale-summary` 左 96px 均分卡（`--surface-2` 底、26px `--blue-text` 数值 + `/ 5 均分`）+ 右 5 档分布（标签列 34px）；简答 `.q-text-answer`（26px 蓝软底首字头像 + 姓名 `--t1` + 班级/时间 `--t3` + 正文 `--surface-2` 圆角条）；提交名单 `.q-roster-row`（头像 + 姓名班级 + 右侧时间/用时）+ `<details class="q-missing">「未提交 N 人」`。
- **手机端**：提醒条复用 `.classwork-alert` 骨架（`position: fixed`、`z-index: 80`、左右 12px、`--surface` 底 + `--line` 边 + 轻投影；`.questionnaire-alert.is-stacked` 在作业提醒同时出现时 `top: calc(76px + env(safe-area-inset-top))`）；课堂入口行与随堂作业同构（44px 图标底座 `--blue-soft` + 标题 + 副文案 + 数字角标 `--blue` 底白字）；抽屉 `dialog.full-panel` 贴底圆角（≤88dvh），`.pq-progress` 吸顶（`position: sticky; top: 0; margin: -14px -16px 12px`，白底 + 底部 1px `--line-soft`）、`.pq-footer` 吸底（`position: sticky; bottom: 0`，负 margin 贴满抽屉宽度，含 `env(safe-area-inset-bottom)`）；进度条 6px `--surface-3` 轨道 + `--blue` 填充；题目 `.pq-question` 无框（题号圆片 24px `--surface-2` + 题干 16px/600 + 选答 `--t3` 斜体）；选项 `.pq-option` 最小高 46px、1px `--line`、`--r-md`，选中 `:has(input:checked)` → `--blue` 描边 + `--blue-soft` 底；评分 `.pq-scale-item` 5 列 46px 方块（选中 `--blue` 底 `--on-blue` 字）；简答 `.pq-textarea` 自适应高度（3 行起，最高 280px）；错误态 `.pq-question[data-invalid='true']` → `--danger-line` 描边 + `--danger-soft` 底 + 行内「此题必答」`--danger`；主按钮 `.pq-submit` 44px `--blue` 底白字，禁用态降透明度；只读回显 `.pq-echo`（`--surface-2` 圆角块，`--t2` 标签 + `--t1` 值）+ 顶部 `.pq-banner`（蓝软底 `--blue-text`「已提交 · MM/DD HH:mm」）；成功态 `.pq-done-check` 56px 蓝软圆 + 对勾描边动画（`@keyframes pq-check-draw`），`prefers-reduced-motion` 下取消动画与过渡。
- **可访问性**：AI 弹层焦点落主题输入框；分段/题型 chips 用 `aria-pressed`；结果分段用既有 `Segmented`（tablist 语义）；进度条 `role="progressbar"` + `aria-valuenow/max/valuetext`；提醒条 `role="status" aria-live="polite"`；抽屉关闭归还焦点到 `#questionnaire-open`，抽屉内被撤回/关闭时焦点回到 `#connection-status`；错误不依赖颜色单通道（红框 + 文字「此题必答」/字段级提示）。

## 11. 统一骨架（2026-12-31，UI-UPGRADE-02）

以学生互动 H5 的三栏白壳为母本，全应用统一为「一套壳 + 四种模板」。方案与六屏原型见 `docs/proposals/unified-shell/`。只统一容器与组件语汇，不增删功能、字段、接口与文案。

- **壳**：`.app` 白底 flex（`--shell-pad 10`、`--shell-gap 8`），左栏 `.sidebar` 196px 文字导航（`--nav-width`；<1440 收为 `--nav-compact 72px` 图标栏，文字隐藏、保留 `title` / `aria-label`）；中栏 `.app-view` 为 `--page` 底 + `--shell-radius 16px` 圆角。
- **左栏**：品牌两行「课堂现场 / mylubaobao」+ 40px 导航项（图标 18 + 13/500，选中 `--blue-soft` + `--blue-text` 600）+ 底部主题行（图标 + 现有 `title` 文案）+ 身份卡（34px 头像 + 名字 / 角色两行；窄收为 44px 头像）。讲台（T3 舞台）不套壳：`.app--stage` 零内边距、零圆角，`.stage-page` 继续铺满视口。
- **中栏页头 / 右栏标题**：`.shell-head`（19/600 标题 + 22px 状态 `chip` + 动作，`padding 18 20 10`）与 `.overview-head`（15/600）为控台、档案库共用类。
- **控台**：原通栏 `meeting-header` 已并入中栏 `.shell-head`；右栏固定「本场设置」标题 + 现场/互动/作业胶囊分段 + 浅灰分组卡（`--surface-2`、12 圆角、`padding 10 12`）；中栏监看卡为白卡 + 内凹灰画板（六档胶囊分段 `border-radius: full`，选中白底轻投影、600），课件条为独立白卡。`--meeting-inspector-width` 与可拖宽保存逻辑不变。
- **档案库**：中栏 `.shell-head` + `.archive-content`（唯一滚动区），右栏 316px「档案分类」列表（行高 44、选中 `--blue-soft`）；<1080 退化为内容上方横排分段（`column-reverse`）。
- **令牌增量（只加布局、不改颜色）**：`--shell-pad / --shell-gap / --nav-width / --nav-compact / --side-width / --shell-radius`；`--rail-width` 保留为 `--nav-compact` 的兼容别名。
- **入口（T2）**：沿用现行居中单卡三行身份 + 鲁宝宝 `bot-128/256` 专属形象 + 38px 表单控件 + 6 格配对码，不改结构（`login-entry.test.ts` 约束）。
- **讲台（T3）**：`M` 面板宽 316px（`--side-width`）、16px 圆角、标题 15/600；纸面六档模块排版不动（受 `stage-page.test.ts` 与铺满视口约束）。
- **手机（T4）**：现场房间对齐母本（2026-12-31 晚，经控台「互动」局域网入口 390×844 实测）：气泡圆角 14 / 尖角 4、鲁宝宝气泡白底 + 1px `--blue-line`（小结仍蓝 soft）、正文 14 / 1.6；分段控件选中为白钮黑字轻投影（去内描边）；输入区从通栏条改为页面底色上的白卡（1px `--line`、16 圆角、聚焦蓝边 + 3px `--ring`），`pill` / `underline` 输入外观改作用在卡片上；房间标题 19/600。结构与 id 不变，`participant-page.test.ts` 通过。
- **讲台等待页（2026-12-31，T3 补充）**：课程待上课 `draft` 时讲台不进入放映，改为整屏等待页 `.stage-page--standby`（与入口页同一视觉语言：白面 `--surface` + 三层 `--entry-glow` 蓝晕光、居中纵排、360px 内容宽）：鲁宝宝 128/256 形象 + 22/600「等待上课」+ 13 `--t2` 说明「管理员开始上课后，讲台会自动进入放映。」+ 次按钮「切换身份」（管理员从讲台进入则显示「返回控台」链接，同 `.stage-standby-action` 语汇：36 高、`--r-md`、1px `--line`、`--surface` 底、hover `--surface-2`）。不挂载放映画面、不弹麦克风 / 全屏引导；控台开始上课后经同一份会议快照自动切入放映。
- **返回与切换身份（2026-12-31）**：进入应用时给原历史记录打 `mylubaobaoEntry: 'choose'` 再压一条 `'app'` 记录，浏览器返回落到 `choose` 即回身份选择（清哈希、保留登录态，可直接选其他身份）；讲台 / 教务改写 hash 时保留该 state。控台 / 档案库身份菜单三键：修改密码（仅管理员）/ 切换身份 / 退出登录 + 一行 `--t3` 提示；讲台等待页「切换身份」、`M` 面板「退出登录」均退出当前会话并清设备令牌后回身份选择。

## 12. 全应用 UI 最终方案落地（2026-12-31，ui-final P0–P5）

按 `docs/proposals/ui-final/DELIVERY.md` 落地，只改 UI 与样式/测试，不动路由、接口、字段、校验、权限、会话流程与接口文案。原型与实测截图见 `docs/proposals/ui-final/`（落地实测：`after-app/`）。

- **P0 令牌**：`tokens.css` 新增 `--pill-tint`（亮 `#dce9ff` / 暗 `#1b3157`），只在入口身份胶囊悬停 / 上次登录时作整枚底色；工作台圆角 10 / 14 散值从控台 / 档案库移除，回归 4/6/8/12/16/20/full 阶梯（入口输入 48 高圆角 14 按入口规格保留）。
- **P1 控台**：`.admin-monitor` 去白卡（透明、无边框、无圆角、无外边距），`.admin-monitor > .meeting-stage` 去内凹灰板（透明、无内边距、圆角 12），监看纸面 `.meeting-canvas` 直接坐灰面（1px `--line-2` 边 + 12 圆角）；课件条 `.admin-monitor > .course-strip` 平铺（无壳、无边框、2px 内缩标题行 + 白卡 12 课件卡）；右栏 `.admin-panel-body .console-section` 由 `--surface-2` 灰卡改为平铺分组（透明底、`padding 14px 0`、`1px --line-2` 底分隔、末项无分隔），分组标题 12.5/600 `--t1`，`console-heading-note` 11.5 `--t3`；分段选中保持白胶囊。
- **P2 档案库**：页面拆为 `.archive-main`（页头 + 唯一滚动区 `.archive-content`）+ `.archive-side`，右栏白壳平铺与控台「本场设置」同一语法：去补角 `border-radius: 0 16 16 0`、去左边框、`padding 0 14px 16px`，标题 15/600（`padding 16px 6px 6px`），分类项 40 高圆角 8、选中 `--blue-soft`；<1080 仍退化顶部横排（`column-reverse`），<650 收窄内边距。
- **P3 入口壳**：新增 `features/auth/entry-shell.tsx/.css`（`EntryShell`：全铺画布 `.entry-screen` 三层淡蓝渐变 + 左上品牌 + 左列 `.entry-art` 同一只鲁宝宝 + 右列 `.entry-panel`），首页身份选择、管理人员登录、主讲人配对、主讲人登录、学生加入与讲台等待六视图共用；全部样式限定在 `.entry-screen / .entry-panel`，不污染工作台 `.field` / `.btn`。`identity-entry.tsx` 三枚 `.pill`（72 高全圆角胶囊，头像复用 `<SpeakerAvatar asset>`：管理人员 `student-5` / 主讲人 `student-7` / 学生 `student-3`，46 圆底恒 `--blue-soft`），悬停 / 聚焦 / 上次登录整枚变 `--pill-tint`（悬停 `--blue-line`，上次登录 `--blue` + 3px `--ring` +「上次登录」22 高小标）。二级页统一：返回位 `.admin-login-back` → 34/600 标题 → `.entry-sub` → `.auth-body`（48 高字段 / 密码眼睛 / 配对码 6 格 56 高 + 透明 `#stage-pair-code`）→ `.auth-actions`（48 高主按钮胶囊）→ `.auth-foot`；提示 / 错误为左侧 2px 竖线一行字。`admin-login.css` 仅保留 `.sr-only` 与 `.admin-login-loading/.admin-login-skeleton(+.short)`。
- **切换身份提示**：新增 `features/auth/switch-notice.ts`（sessionStorage 键 `mylubaobao:switch-identity` / `mylubaobao:switch-notice`）。身份菜单「切换身份」先记上次身份与提示再调原 `onLogout()`；「退出登录」不记。回首页后 `IdentityEntry` 读一次即删：上次身份胶囊高亮并带「上次登录」标、顶部一行「已退出{管理员|教务组|主讲人|讲台}身份，可选择其他身份登录。」；讲台等待页「切换身份」同样写入（有账号名按主讲人、配对会话按讲台）。
- **P4 鲁宝宝**：新增 `components/brand/mascot.tsx/.css`（纯 rAF 引擎：九层素材 / 视线跟随 ±7.6·±5.8 / 头部阻尼弹簧 k92·c11.8 与 ±15°·∓10°·±4.5° / 随机眨眼 70·30·110·60 / 五种表情 calm·curious·happy·laugh·surprise / 点击 950ms 大笑 / 空闲 1.8s 游移与瞥视 / `prefers-reduced-motion` 归零 / 触屏不跟踪 / `aria-hidden`）；九层 512 网格 WebP 放 `public/avatars/bot/bot-*.webp`（约 60KB，由 `scripts/build-mascot-assets.py` 从 `bot-256.webp` 派生），原 `bot-128/256` 与 `student-1..8` 不动；`icon.tsx` 增 `info` / `alert` 线性图标。
- **P5 讲台等待**：`StageStandby` 并入 `EntryShell`（同一画布同一只鲁宝宝）：34/600「等待上课」+ `.entry-sub` 说明 + `.standby-state`（6px 蓝点脉冲 +「等待中」）+ `.entry-account`（`student-7` 头像 + 账号名·主讲人）+ 48 高描边胶囊「切换身份」（管理员从控台进入时为 `#/admin`「返回控台」链接）+ `.auth-foot`；旧 `.stage-page--standby/.stage-standby*` 样式已清理。
- **验证**：`typecheck / lint / test（748 项）/ build` 全绿；只经 `http://127.0.0.1:5173/` 无头 Chrome 实测 47/47 项通过、控制台零错误：入口三枚胶囊头像 `student-5/7/3`、悬停整枚 `rgb(220,233,255)` / 描边 `rgb(199,219,255)`、头像圆底三态恒 `rgb(234,242,255)`；上次登录 `rgb(220,233,255)` + `rgb(37,99,235)` 描边 + 3px ring +「上次登录」+ 提示文案；鲁宝宝视线 `gx 6.97 / ry 13.84°`、悬停 `grin 1`、点击 `happy 0.99`、950ms 恢复、reduced-motion 归零；控台监看 / 课件条 / 右栏分组去壳读数；档案库右栏无补角无左边框、<1080 横排；1440/1280/1100/1000/900/390 无横向溢出；暗色入口与控台、配对码 6 格、空密码错误关联 `aria-describedby` 均实测通过。
