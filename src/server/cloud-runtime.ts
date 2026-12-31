import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const runtimeFilename = 'cloud-runtime.json';
const maximumRuntimeBytes = 8_192;

type StoredRuntime = {
  version: 1;
  port: number;
  accessPassword?: string;
  allowedHost?: string;
  qianwenApiKey?: string;
  streamingCaptionApiKey?: string;
  meteredApiKey?: string;
  publicAccess?: boolean;
};

function optionalSecret(value: unknown, maximumLength: number) {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= maximumLength);
}

function readRuntime(path: string, port?: number): StoredRuntime | undefined {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (Buffer.byteLength(source) > maximumRuntimeBytes) throw new Error('云端运行配置文件无效。');
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new Error('云端运行配置文件无效。'); }
  if (!value || typeof value !== 'object') throw new Error('云端运行配置文件无效。');
  const stored = value as Partial<StoredRuntime>;
  if (stored.version !== 1 || !Number.isInteger(stored.port) || stored.port! < 1 || stored.port! > 65_535 ||
      !optionalSecret(stored.accessPassword, 512) ||
      !optionalSecret(stored.allowedHost, 253) || !optionalSecret(stored.qianwenApiKey, 1_024) ||
      !optionalSecret(stored.streamingCaptionApiKey, 1_024) ||
      !optionalSecret(stored.meteredApiKey, 1_024) ||
      (stored.publicAccess !== undefined && typeof stored.publicAccess !== 'boolean')) {
    throw new Error('云端运行配置文件无效。');
  }
  return port === undefined || stored.port === port ? stored as StoredRuntime : undefined;
}

function writeRuntime(path: string, runtime: StoredRuntime) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stage = join(directory, `.cloud-runtime-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(stage, JSON.stringify(runtime), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(stage, path);
  } finally {
    rmSync(stage, { force: true });
  }
}

export function resolveCloudRuntime(dataDirectory: string, port: number, environment: NodeJS.ProcessEnv = process.env) {
  const requestedMode = environment.MYLUBAOBAO_DEPLOY_MODE?.trim();
  const explicitCloud = requestedMode === 'cloud';
  const runtimePath = join(dataDirectory, 'secrets', runtimeFilename);
  // 平台重启 Node 时可能只重新注入 PORT。仅在这个场景读取同沙箱内的恢复配置，
  // 本机开发或显式 local 模式不会因此被切换成云端。
  const stored = !requestedMode && environment.PORT?.trim() ? readRuntime(runtimePath, port) : undefined;
  // 显式云端发布：publicAccess 只由本次环境变量决定（不注入即关闭旧的完全公开），
  // 口令与千问 Key 本次未传时沿用同沙箱已有配置，避免重新发布把口令或 Key 冲掉。
  const previous = explicitCloud ? readRuntime(runtimePath) : stored;
  const cloudMode = explicitCloud || stored !== undefined;
  const publicAccess = explicitCloud ? environment.MYLUBAOBAO_PUBLIC_ACCESS === '1' : stored?.publicAccess === true;
  const accessPassword = environment.MYLUBAOBAO_ACCESS_PASSWORD?.trim() || previous?.accessPassword;
  const allowedHost = environment.MYLUBAOBAO_ALLOWED_HOST?.trim() || previous?.allowedHost;
  const qianwenApiKey = environment.MYLUBAOBAO_QWEN_API_KEY?.trim() || previous?.qianwenApiKey;
  const streamingCaptionApiKey = environment.MYLUBAOBAO_QWEN_STREAMING_ASR_KEY?.trim() || previous?.streamingCaptionApiKey;
  // 千问按量 Key（非 sk-sp-）：模型路由的按量通道凭据，未注入时沿用同沙箱已有配置。
  const meteredApiKey = environment.MYLUBAOBAO_QWEN_METERED_KEY?.trim() || previous?.meteredApiKey;
  // 云端与本地统一用管理员密码登录（数据目录 admin-auth.json），不再要求环境变量访问口令。
  // accessPassword 仅兼容读取旧配置，不再作为认证依据。
  if (explicitCloud) {
    writeRuntime(runtimePath, {
      version: 1, port,
      ...(accessPassword ? { accessPassword } : {}),
      ...(allowedHost ? { allowedHost } : {}), ...(qianwenApiKey ? { qianwenApiKey } : {}),
      ...(streamingCaptionApiKey ? { streamingCaptionApiKey } : {}),
      ...(meteredApiKey ? { meteredApiKey } : {}),
      ...(publicAccess ? { publicAccess: true } : {}),
    });
  }
  return {
    cloudMode, publicAccess, accessPassword, allowedHost, qianwenApiKey,
    streamingCaptionApiKey, ...(meteredApiKey ? { meteredApiKey } : {}), restored: stored !== undefined,
  };
}
