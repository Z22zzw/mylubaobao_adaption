# mylubaobao · 课堂互动工作台

开发者交接版 · 2026-12-31 · package.json 版本 0.1.0

同一套 Node.js 服务提供教师控台、讲台放映、学生手机互动和档案管理。前端使用 React 19、TypeScript 和 Vite，后端使用 Fastify 5 与 Node 内置 SQLite。交付物为源码，首次运行会创建空数据目录，无预置账号密码、名单、课件或服务密钥。

## 1. 首次运行

使用 **Node.js 24.x** 和 npm 11。交付验收环境为 macOS arm64、Node.js 24.18.0、npm 11.16.0。项目直接执行 TypeScript，并使用内置 SQLite。建议使用已验证版本，即使 `engines` 允许部分更早版本。

解压后，在含有 `package.json` 的目录执行以下命令。首次安装需要访问 npm 软件源或具备完整缓存。

```sh
node -v
npm -v
npm ci
npm run dev
```

1. 打开 <http://127.0.0.1:5173/>。只运行一个开发服务。开发脚本会自动启动内部 API 和 Vite 代理，无需单独启动后端。
2. 首次访问先设置管理员密码，长度 8–128 位，去除两端空格后至少 8 位。日后选择「管理人员」，使用账号 `admin` 登录。管理员可在「档案库 → 常驻人员」创建教务组或主讲人账号。
3. 在控台打开讲台，先跳过麦克风设置即可验证基本流程。点击「上课 → 下课 → 继续上课 → 结束课程」，确认后应出现新的待上课课程，上一场可在「档案库 → 课堂记录」中查看和导出。
4. 在控台「互动」中开启参与入口，使用生成的二维码或邀请链接测试手机端。手机需要能够访问该入口。手机上的回环地址指向手机自身。
5. 按 Ctrl+C 停止开发服务。再次启动会读取同一数据目录。

**录音与授权**　讲台已选择麦克风且获准采音时，上课可能自动录音和转写。测试前先告知参与者。配对码用于建立设备授权，已配对的设备可以跨课程续连。共享设备用完后在讲台按 `M` 选择「退出登录」，或在控台「讲台已配对」中撤销配对或换码。结束课程本身不会清除长期设备授权。

## 2. 从哪里开始读代码

| 要修改的内容 | 入口 |
| --- | --- |
| 登录、角色、页面跳转 | `src/app/main.tsx`、`src/app/app.tsx`、`src/app/router.ts`、`src/features/auth/` |
| 控台、讲台与课件 | `src/features/admin/`、`src/features/stage/`、`src/features/meeting/` |
| 手机端和档案 | `src/features/participant/`、`src/features/archive/`、`src/features/staff/` |
| 共用数据结构和模型选择 | `src/contracts/`、`src/contracts/ai-capabilities.ts` |
| 服务启动、认证、中间件 | `src/server/main.ts`、`src/server/app.ts`、`src/server/modules/auth/` |
| 业务与存储 | `src/server/modules/`、`src/server/db/migrations/` |
| 语音、OCR、文档适配器 | `src/server/adapters/`，保留其中的 Swift 和 Node 源文件 |
| 组件、主题、静态资源 | `src/components/`、`src/styles/tokens.css`、`public/`、[设计系统](docs/design-system.md) |

管理员默认进入 `#/admin`。主讲人和配对设备进入 `#/stage`，教务组进入 `#/archive`。手机端使用服务生成的邀请入口。修改权限时同时检查服务端路由和前端显示条件。

调试课堂状态时，先看 `GET /api/meetings/current` 的快照。控台向 `POST /api/meetings/:id/commands` 发送动作、请求标识和预期版本。服务端校验并落库，页面通过长轮询接收更新。遇到 `REVISION_CONFLICT` 时重新读取快照。课堂命令和测试位于 `src/server/modules/meetings/`。

## 3. 数据与可选能力

基础工作台可无密钥启动。在启动进程前注入环境变量。本项目服务端没有自动加载根目录 `.env` 的步骤。密钥仅通过服务端或部署平台的密钥管理功能提供，切勿加入客户端变量、前端代码或 Git。

| 环境变量 | 用途 |
| --- | --- |
| `MYLUBAOBAO_DATA_DIR` | 可写数据目录，默认项目下的 `local-data/`。建议使用绝对路径。 |
| `MYLUBAOBAO_QWEN_API_KEY` | 可选的千问服务凭据。纪要、鲁宝宝、语音等按模型及账号权限使用。 |
| `MYLUBAOBAO_QWEN_STREAMING_ASR_KEY` | 可选的按量流式识别凭据。Token Plan 使用上方主密钥对应的通道。 |
| `MYLUBAOBAO_WORD_CONVERTER` | 可选的 macOS LibreOffice 程序绝对路径，指向应用包内的 `Contents/MacOS/soffice`。 |
| `MYLUBAOBAO_DEPLOY_MODE` | 本机开发可不设，云端显式设置为 `cloud`。 |
| `MYLUBAOBAO_ALLOWED_HOST` | 云端 HTTPS 公网主机名，不含协议和路径，用于来源校验。 |
| `PORT` | 由云端平台分配。本地开发保留默认值。 |

- **持久化**　应用自动建立数据库并按模块执行迁移，无需手工执行 SQL。停服后整体备份数据目录，包括 SQLite、附件、录音、`admin-auth.json` 和 `secrets/`。备份需限制访问并加密保存。恢复时使用兼容的程序版本和独立目录，避免两个实例并发写入。
- **本机能力**　本机字幕和图片名单 OCR 需要 macOS 26 及支持对应 SDK 的 Swift 工具链。可用 `xcrun --find swiftc` 检查。无 OCR 环境可导入表格。Word 简化预览可能省略图片与表格线。PDF 有 JS 渲染回退。
- **字幕与 AI**　本机默认字幕来源为 `native`，云端默认为 `qwen`。管理员可用 `GET /api/settings/captions` 查看状态，在字幕停止时用同路径 PUT 提交 `{"source":"qwen"}` 或 `{"source":"native"}`。启用外部模型前核对账号授权、费用与音频、字幕、图片等数据的处理范围。密钥本身不保证模型可用。

## 4. 验证和部署

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm audit
```

测试文件与实现相邻。可用 `node --test src/server/app.test.ts` 单独检查服务装配、认证和权限。开发服务运行时，访问 `/api/healthz` 应返回 `status=ok`，该探针只表示进程可响应。用 `/api/auth/session` 判断初始化和登录状态。

云端使用单实例和持久化数据卷。先限制入口为部署人员可访问，配置 HTTPS 反向代理、主机名、运行模式和数据目录，再按顺序执行：

```sh
npm ci
npm run build
npm start
```

- `npm start` 会再次调用 Vite 构建并启动 Node 服务。运行环境须包含开发依赖和可写构建目录。保留 `src/`、`public/`、入口及配置文件，仅上传 `dist/` 无法运行后端。
- 首次设密完成后再开放外部访问。保留登录验证，勿开启 `MYLUBAOBAO_PUBLIC_ACCESS`。旧变量 `MYLUBAOBAO_ACCESS_PASSWORD` 不能替代管理员设密。云端可能在数据卷的 `secrets/cloud-runtime.json` 保存恢复配置。
- 反向代理应保留请求来源信息，支持长轮询和课件上传。上线前验证未登录访问受限、角色权限、重启后数据保留及设备撤权。
- 如出现端口冲突，先确认占用者并停止旧实例。遇到原生模块错误，请在目标平台使用 Node 24 重新运行 `npm ci`，不要跨系统复制依赖目录。

## 5. 交付范围

参见[交付检查记录](docs/handoff.md)。依赖版本固定在 `package-lock.json`。字体许可见 [Inter](licenses/inter-LICENSE.txt) 和 [Noto Sans SC](licenses/noto-sans-sc-LICENSE.txt)。第三方依赖的许可见对应包的元数据和许可文件。

可选 macOS 启动器的 Objective-C 源码在 `scripts/macos-launcher.m`，资源在 `scripts/macos/`，不含已编译程序或签名。网页开发无需构建此启动器。

提交版本库前请检查暂存文件，排除数据目录、服务密钥、部署配置、备份和构建产物。若自定义数据目录位于项目内，请将其路径加入 `.gitignore`。
