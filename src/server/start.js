// 预览启动器对 .ts 入口做静态检测，会误判为"需要 tsx/ts-node"。
// 本机 Node v22 原生支持 TypeScript 类型剥离，此 .js 薄入口与
// `node src/server/main.ts` 启动语义完全一致（含 projectDirectory 解析），
// 仅用于让启动器识别为可直接运行的 JavaScript 入口。
//
// 生产/云端启动前先用当前源码重建前端产物：发布工具上传源码会排除 dist/，
// 若沙箱遗留旧构建，线上会一直显示旧版本。这里在启动服务前同步 build，
// 保证线上产物始终来自本次发布的源码（宪法第 3 条：当前源码构建后发布）。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectDirectory = fileURLToPath(new URL('../../', import.meta.url));
const viteBin = fileURLToPath(new URL('../../node_modules/vite/bin/vite.js', import.meta.url));
const build = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: projectDirectory,
  stdio: 'inherit',
});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

await import('./main.ts');
