const captionPollInterval = 500;

export function setupCaptions({ request, canRead, closeEntry, RequestError }) {
  const card = document.getElementById('captions');
  const empty = document.getElementById('captions-empty');
  const finalText = document.getElementById('captions-final-text');
  // 手机端不再展示实时字幕；缺少挂载点时提供无操作实现。
  if (!card || !empty || !finalText) return { version: 0, revoke() {}, apply() {}, push() {} };
  let authorized = false;
  let version = 0;
  let revision = -1;
  let timer;
  let pending = null;
  let pushedAt = 0;

  function revoke() {
    version += 1;
    authorized = false;
    revision = -1;
    clearTimeout(timer);
    pending?.abort();
    pending = null;
    card.hidden = empty.hidden = true;
    finalText.textContent = '';
  }

  function isCurrent() {
    return authorized && !document.hidden && canRead();
  }

  // 应用一份字幕快照（轮询响应或长轮询推送）；返回 false 表示数据无效。
  function applyValue(value) {
    if (!Number.isSafeInteger(value?.revision) || value.revision < 0 ||
        (value.final !== null && typeof value.final !== 'string') ||
        (value.partial !== null && typeof value.partial !== 'string')) return false;
    if (value.revision < revision) return true;
    revision = value.revision;
    // 中间字幕优先显示，定稿后回落到最后一句。
    const text = value.partial || value.final || '';
    card.hidden = false;
    empty.hidden = !!text;
    if (finalText.textContent !== text) finalText.textContent = text;
    return true;
  }

  async function poll() {
    if (!isCurrent()) return;
    const controller = new AbortController();
    pending = controller;
    try {
      const value = await request('captions', undefined, { controller });
      if (pending !== controller || !isCurrent()) return;
      if (!applyValue(value)) { revoke(); return; }
    } catch (error) {
      if (pending !== controller || !isCurrent()) return;
      if (error instanceof RequestError && (error.status === 401 || error.status === 410)) closeEntry();
      else revoke();
    } finally {
      if (pending === controller) {
        pending = null;
        // 实时推送在出数时，轮询只做兜底；推送断流则回到 500ms。
        if (isCurrent()) timer = setTimeout(() => void poll(), Date.now() - pushedAt < 3000 ? 5_000 : captionPollInterval);
      }
    }
  }

  return {
    get version() { return version; },
    revoke,
    /** 长轮询推送的字幕快照：与轮询同口径应用，不额外发请求。 */
    push(value) {
      if (!isCurrent() || !applyValue(value)) return;
      pushedAt = Date.now();
    },
    apply(enabled) {
      if (!enabled) {
        if (authorized) revoke();
      } else if (!authorized && !document.hidden && canRead()) {
        authorized = true;
        void poll();
      }
    },
  };
}
