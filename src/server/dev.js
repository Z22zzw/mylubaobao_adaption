// 本地开发唯一入口：只保留一个固定端口（PORT，默认 5173）。
// Vite 在该端口提供页面；API 每次都从当前源码新启，监听系统分配的临时端口，
// 通过 Vite 的 /api 代理访问。绝不复用已运行的 API 进程，避免旧代码污染。
import { spawn, spawnSync } from 'node:child_process';

const webPort = Number(process.env.PORT?.trim() || '5173');
if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
  throw new Error('本地预览端口必须是 1–65535 的整数。');
}

// Student PPT renderer is served by the participant listener as well as the main app.
const build = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);
const children = new Set();
let closing = false;

function close(code = 0) {
  if (closing) return;
  closing = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 300).unref();
}
process.once('SIGINT', () => close());
process.once('SIGTERM', () => close());

function run(args, env, capture) {
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    env: { ...process.env, ...env },
  });
  children.add(child);
  if (capture) {
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      buffered += chunk;
      capture(buffered);
    });
  }
  child.once('exit', (code, signal) => {
    children.delete(child);
    if (!closing) close(code ?? (signal ? 1 : 0));
  });
  return child;
}

console.log(`启动本地唯一入口 http://127.0.0.1:${webPort}/ （API 使用临时内部端口，不对外暴露）`);

let apiPort = 0;
let resolveApiPort;
const apiReady = new Promise((resolve) => { resolveApiPort = resolve; });

// PORT=0 让系统分配空闲端口，重启必然换端口，从根上杜绝与旧进程共用。
run(['src/server/main.ts', '--dev'], {
  PORT: '0',
  MYLUBAOBAO_PORT: '0',
}, (output) => {
  if (apiPort) return;
  const match = output.match(/已启动\s+http:\/\/127\.0\.0\.1:(\d+)/);
  if (!match) return;
  apiPort = Number(match[1]);
  console.log(`API 已从当前源码新启，内部端口 ${apiPort}`);
  resolveApiPort(apiPort);
});

const timeout = setTimeout(() => {
  if (!apiPort) {
    console.error('API 启动超时，已退出，避免连接到旧进程。');
    close(1);
  }
}, 20_000);
timeout.unref();

await apiReady;
clearTimeout(timeout);

run(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
  MYLUBAOBAO_PORT: String(apiPort),
});
