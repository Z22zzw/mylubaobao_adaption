import { access, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { resolveCloudRuntime } from './cloud-runtime.ts';
import { createLocalAdminAuth } from './modules/auth/local-admin-auth.ts';
import { runMeetingHarness } from './modules/agent/meeting-harness-runtime.ts';
import { resolveModelRouting } from '../contracts/model-routing.ts';
import { resolveBotLimits } from '../contracts/interaction.ts';

const projectDirectory = fileURLToPath(new URL('../../', import.meta.url));
const dataDirectory = resolve(process.env.MYLUBAOBAO_DATA_DIR || join(projectDirectory, 'local-data'));
const distDirectory = process.argv.includes('--dev') ? undefined : join(projectDirectory, 'dist');
// 本机唯一入口固定 5173；dev.js 会给内部 API 注入临时端口，云端由平台注入 PORT。
const port = Number(process.env.PORT?.trim() || process.env.MYLUBAOBAO_PORT?.trim() || '5173');
// 0 仅用于 dev.js 让系统分配临时内部端口；对外入口始终是 5173。
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('服务端口必须是 0–65535 的整数。');
const runtime = resolveCloudRuntime(dataDirectory, port);
const { cloudMode, publicAccess, qianwenApiKey, streamingCaptionApiKey, meteredApiKey } = runtime;
const host = cloudMode ? '0.0.0.0' : '127.0.0.1';

function publicInteractionConfig() {
  const address = process.env.MYLUBAOBAO_PUBLIC_ORIGIN?.trim();
  const configuredPort = process.env.MYLUBAOBAO_PUBLIC_PORT?.trim();
  if (!address && !configuredPort) return undefined;
  let url: URL;
  try { url = new URL(address ?? ''); }
  catch { throw new Error('MYLUBAOBAO_PUBLIC_ORIGIN 需要有效的 HTTPS 地址。'); }
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
      !/^[a-z0-9.-]{1,253}$/i.test(url.hostname)) {
    throw new Error('MYLUBAOBAO_PUBLIC_ORIGIN 需要 HTTPS 主机地址，不能包含路径、参数或凭据。');
  }
  const listenerPort = Number(configuredPort);
  if (!configuredPort || !/^\d{1,5}$/.test(configuredPort) || listenerPort < 1 || listenerPort > 65535 || listenerPort === port) {
    throw new Error('MYLUBAOBAO_PUBLIC_PORT 需要与管理端不同的本机端口（1–65535）。');
  }
  return { origin: url.origin, port: listenerPort };
}

async function main() {
  // 云端为单端口沙箱，公网参与者入口由平台反代提供，不启用本机第二端口的独立公网入口。
  const publicInteraction = cloudMode ? undefined : publicInteractionConfig();
  if (distDirectory) {
    try {
      await access(join(distDirectory, 'index.html'));
    } catch {
      throw new Error('找不到 dist/index.html，请先运行 npm run build。');
    }
  }
  await mkdir(dataDirectory, { recursive: true });
  const app = createApp({
    databasePath: join(dataDirectory, 'mylubaobao.sqlite'),
    meetingHarness: runMeetingHarness,
    publicInteraction,
    wordConverterPath: process.env.MYLUBAOBAO_WORD_CONVERTER?.trim() || undefined,
    qianwenApiKey,
    streamingCaptionApiKey,
    meteredApiKey,
    // 运行期模型路由 / 鲁宝宝上限：环境变量可覆盖，不改代码（默认值见 contracts/model-routing.ts 与 interaction.ts）。
    routing: resolveModelRouting(process.env),
    botLimits: resolveBotLimits(process.env),
    ...(distDirectory ? { distDirectory } : {}),
    // 云端与本地统一：管理员密码 + 人员账号 + 讲台配对码，不再使用独立访问口令页。
    cloudMode,
    publicAccess,
    allowedHost: cloudMode ? runtime.allowedHost : undefined,
    adminAuth: createLocalAdminAuth(join(dataDirectory, 'admin-auth.json')),
  });

  try {
    const address = await app.listen({ host, port });
    console.log(`mylubaobao 已启动 ${address}`);
  } catch (error) {
    await app.close();
    throw error;
  }

  async function close() {
    try {
      await app.close();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
