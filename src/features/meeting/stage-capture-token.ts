/**
 * 讲台端采音令牌：管理员同机打开讲台页时，管理员 cookie 本身没有采音写权限，
 * 讲台页加载时向服务端领取一次性令牌，随录音/字幕写请求附带（X-Stage-Capture）。
 * 讲台配对会话与主讲人账号不依赖令牌，但同样附带也无副作用。
 */
const captureTokenPath = '/api/stage/capture-token';

let token: string | null = null;
let pending: Promise<string | null> | null = null;

export function currentStageCaptureToken(): string | null {
  return token;
}

export function ensureStageCaptureToken(): Promise<string | null> {
  if (token) return Promise.resolve(token);
  pending ??= fetch(captureTokenPath, { method: 'POST', cache: 'no-store' })
    .then(async response => {
      const body = response.ok ? await response.json().catch(() => null) as { token?: unknown } | null : null;
      token = typeof body?.token === 'string' && body.token ? body.token : null;
      return token;
    })
    .catch(() => null)
    .finally(() => { pending = null; });
  return pending;
}
