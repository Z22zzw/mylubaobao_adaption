import { createLocalCredentialFile } from './local-credential-file.ts';
import { ProviderError } from './provider-input.ts';

// Token Plan（sk-sp-）与按量 Key（sk-ws- / sk-）都接受：统一配置层用单 Key 覆盖全部能力。
const keyPattern = /^sk-[A-Za-z0-9._~+/=-]{12,1021}$/;

export function createQianwenCredential(databasePath: string, environmentKey?: string) {
  const file = createLocalCredentialFile(databasePath, 'qwen-chat.key');
  // 环境变量注入的 Key 不再复制到 qwen-chat.key；云端进程恢复使用独立的 600 权限运行配置。
  const envKey = environmentKey?.trim();
  const hasEnvironmentKey = !!envKey && keyPattern.test(envKey);
  try {
    if (!hasEnvironmentKey && file.read() === null) {
      const legacy = createLocalCredentialFile(databasePath, 'qwen-caption.key').read();
      if (legacy && keyPattern.test(legacy)) file.write(legacy, { ifAbsent: true });
    }
  } catch {
    // Credential permissions must not prevent the local workspace from starting.
  }

  function load() {
    if (hasEnvironmentKey) return envKey;
    const key = file.read();
    return key && keyPattern.test(key) ? key : undefined;
  }

  return {
    read() {
      try { return load(); }
      catch { return undefined; }
    },
    status() {
      try { return load() ? 'configured' as const : 'missing' as const; }
      catch { return 'unavailable' as const; }
    },
    save(value: unknown) {
      const key = value !== null && typeof value === 'object' && Object.keys(value).length === 1 &&
        'apiKey' in value && typeof value.apiKey === 'string' ? value.apiKey.trim() : '';
      if (!keyPattern.test(key)) {
        throw new ProviderError(400, 'INVALID_QIANWEN_CREDENTIAL', '请粘贴千问 AI 平台的 API Key（Token Plan 或按量 Key）。');
      }
      if (hasEnvironmentKey) {
        throw new ProviderError(409, 'QIANWEN_CREDENTIAL_MANAGED', '千问 Key 由环境变量配置，当前环境不支持在页面保存。');
      }
      try {
        file.write(key);
      } catch {
        throw new ProviderError(503, 'QIANWEN_CREDENTIAL_WRITE', '无法保存千问 API Key，请检查本机数据目录权限。');
      }
      return { saved: true } as const;
    },
  };
}

/**
 * 低延迟字幕用的按量 Key（sk-ws- / sk-）旧流式 ASR 通道。
 * Token Plan 的 sk-sp- Key 走 realtime-caption-adapter（qwen-audio-3.0-realtime-plus），
 * 不在这里读取；这里只在按量 Key 存在时保留原流式识别能力。
 */
export function createStreamingCaptionCredential(databasePath: string, environmentKey?: string) {
  const captionFile = createLocalCredentialFile(databasePath, 'qwen-caption.key');
  const chatFile = createLocalCredentialFile(databasePath, 'qwen-chat.key');
  const envKey = environmentKey?.trim();

  return {
    read() {
      if (envKey && keyPattern.test(envKey) && !envKey.startsWith('sk-sp-')) return envKey;
      for (const file of [captionFile, chatFile]) {
        try {
          const key = file.read();
          if (key && keyPattern.test(key) && !key.startsWith('sk-sp-')) return key;
        } catch {
          // 凭据文件损坏或权限异常时继续尝试下一个来源。
        }
      }
      return undefined;
    },
  };
}
