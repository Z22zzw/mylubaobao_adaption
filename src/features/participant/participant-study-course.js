// 电脑端左栏：讲台当前课件的只读镜像（图片 / PDF / Word / PPT / 文本）。
// 由 participant.js 在拿到 state.stageCourse 后调用 apply；手机端不参与布局，不发起任何课件请求。
const imageMime = /^image\/(png|jpeg|gif|webp)$/i;
const viewableKinds = new Set(['image', 'pdf', 'word', 'ppt', 'text']);
// 与服务端 maxAssetBytes 一致：允许上传的 PPT 就要能在电脑端拉下来。
const maxPptBytes = 150 * 1024 * 1024;
const desktopQueryText = '(min-width: 1024px)';

export function setupStudyCourse({ request, refresh, RequestError, uuidPattern }) {
  const pane = document.getElementById('study-pane');
  const title = document.getElementById('study-title');
  const pageBadge = document.getElementById('study-page');
  const stage = document.getElementById('study-stage');
  const message = document.getElementById('study-message');
  const messageText = document.getElementById('study-message-text');
  const retry = document.getElementById('study-retry');
  // 缺少挂载点时提供无操作实现，避免初始化中断（与 participant-course.js 同一约定）。
  if (!pane || !title || !pageBadge || !stage || !message || !messageText || !retry) {
    return { version: 0, apply() {}, revoke() {}, setDesktop() {} };
  }

  const desktopQuery = window.matchMedia(desktopQueryText);
  let desktop = desktopQuery.matches;
  let version = 0;
  let latest = null;
  let selected;
  let idle = false;
  let pending = null;
  let objectUrl = null;
  let ppt = null;
  let hasContent = false;
  let loadedKind = null;
  let shownPage = 1;
  let pageCount = 0;
  let pageKey;
  let pageRetries = 0;

  function revokeObjectUrl() {
    if (!objectUrl) return;
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }

  function destroyPpt() {
    if (!ppt) return;
    try { ppt.destroy(); } catch { /* 查看器已卸载 */ }
    ppt = null;
  }

  function clearStage() {
    revokeObjectUrl();
    destroyPpt();
    stage.replaceChildren();
    hasContent = false;
    loadedKind = null;
    pageCount = 0;
    pageKey = undefined;
  }

  function setMessage(text, showRetry = false) {
    messageText.textContent = text;
    retry.hidden = !showRetry;
    message.hidden = !text;
  }

  function setBadge(text) {
    pageBadge.hidden = !text;
    pageBadge.textContent = text || '';
  }

  function renderTitle(name) {
    title.textContent = name || '讲台课件';
  }

  function renderPageBadge() {
    if (!hasContent || !selected) { setBadge(''); return; }
    const paged = selected.kind === 'pdf' || selected.kind === 'word';
    if (selected.kind === 'ppt' || paged) {
      setBadge(pageCount > 0 ? `第 ${shownPage} / ${pageCount} 页` : `第 ${shownPage} 页`);
    } else {
      setBadge('');
    }
  }

  function normalize(value) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || typeof value.id !== 'string' || !uuidPattern.test(value.id) ||
        typeof value.name !== 'string' || typeof value.kind !== 'string' ||
        !Number.isSafeInteger(value.page) || value.page < 1) return null;
    return value;
  }

  function showIdle() {
    if (pending) { pending.controller.abort(); pending = null; }
    clearStage();
    selected = undefined;
    shownPage = 1;
    pageRetries = 0;
    idle = true;
    renderTitle('');
    setBadge('');
    setMessage('讲台暂未展示课件');
  }

  function suspend() {
    if (pending) { pending.controller.abort(); pending = null; }
    clearStage();
    selected = undefined;
    idle = false;
    renderTitle('');
    setBadge('');
    setMessage('');
  }

  async function loadPptMount() {
    const existing = globalThis.mylubaobaoPpt;
    if (existing && typeof existing.mount === 'function') return existing.mount;
    await import('/participant-assets/participant-ppt.js');
    const loaded = globalThis.mylubaobaoPpt;
    if (!loaded || typeof loaded.mount !== 'function') throw new Error('PPT 放映器不可用');
    return loaded.mount;
  }

  function start(next) {
    if (pending) { pending.controller.abort(); pending = null; }
    clearStage();
    selected = next;
    pageRetries = 0;
    shownPage = next.page;
    idle = false;
    renderTitle(next.name);
    setBadge('');
    if (!next.viewable || !viewableKinds.has(next.kind)) {
      setMessage('该课件暂不支持在电脑查看');
      return;
    }
    void load(next);
  }

  function pageError(next) {
    const { kind } = next;
    if (kind === 'ppt') return '无法放映课件，请重试。';
    if (kind === 'pdf' || kind === 'word') return `无法读取${kind === 'pdf' ? ' PDF' : ' Word'} 第 ${next.page} 页，请重试。`;
    return '无法读取课件，请重试。';
  }

  function handleError(next, error) {
    const status = error instanceof RequestError ? error.status : 0;
    const code = error instanceof RequestError ? error.code : '';
    if (status === 401 || (status === 410 && code === 'INTERACTION_CLOSED')) {
      clearStage();
      selected = undefined;
      setMessage('正在重新连接课堂…');
      void refresh();
      return;
    }
    if (code === 'COURSE_PAGE_CHANGED') {
      pageKey = undefined;
      pageRetries += 1;
      if (pageRetries > 2) {
        setMessage('页码正在变化，请稍后重试。', true);
        return;
      }
      setMessage('正在同步讲台页码…');
      void refresh();
      return;
    }
    if (status === 403 || code === 'COURSE_UNAVAILABLE') {
      clearStage();
      setMessage('当前课件已关闭。');
      void refresh();
      return;
    }
    clearStage();
    setMessage(pageError(next), true);
  }

  async function load(next) {
    if (pending) pending.controller.abort();
    const controller = new AbortController();
    const paged = next.kind === 'pdf' || next.kind === 'word';
    pending = { controller, page: paged ? next.page : 1 };
    const current = () => pending?.controller === controller && selected === next && desktop;
    // 翻页时保留上一页画面，直到新页读取成功再替换；换课件才清空并显示读取中。
    const keepContent = hasContent && loadedKind === next.kind;
    if (!keepContent) {
      clearStage();
      setMessage('正在读取课件…');
    }
    retry.hidden = true;
    try {
      const path = 'desktop-course/' + encodeURIComponent(next.id) + (paged ? '?page=' + next.page : '');
      const timeoutMs = paged ? (next.kind === 'word' ? 90_000 : 45_000) : (next.kind === 'ppt' ? 60_000 : 20_000);
      const { blob, headers } = await request(path, undefined, {
        controller, file: true, timeoutMs,
        maxFileBytes: next.kind === 'ppt' ? maxPptBytes : undefined,
      });
      if (!current()) return;
      const mime = blob.type.split(';')[0].trim();
      if (next.kind === 'text') {
        if (mime !== 'text/plain') throw new Error('课件格式无效');
        const body = await blob.text();
        if (!current()) return;
        clearStage();
        const text = document.createElement('pre');
        text.className = 'study-text';
        text.tabIndex = 0;
        text.textContent = body;
        stage.append(text);
        hasContent = true;
        loadedKind = next.kind;
        shownPage = next.page;
        pageKey = undefined;
        setMessage('');
        renderPageBadge();
      } else if (next.kind === 'ppt') {
        const bytes = await blob.arrayBuffer();
        if (!current()) return;
        const mount = await loadPptMount();
        if (!current()) return;
        clearStage();
        const box = document.createElement('div');
        box.className = 'study-ppt';
        const viewport = document.createElement('div');
        viewport.className = 'study-ppt-viewport';
        box.append(viewport);
        stage.append(box);
        let viewer;
        try {
          viewer = await mount(viewport, bytes, next.page);
        } catch {
          clearStage();
          setMessage('无法放映课件，请重试。', true);
          return;
        }
        if (!current()) {
          try { viewer.destroy(); } catch { /* 已卸载 */ }
          return;
        }
        ppt = viewer;
        pageCount = Number.isSafeInteger(viewer.count) && viewer.count > 0 ? viewer.count : 0;
        shownPage = next.page;
        loadedKind = next.kind;
        hasContent = true;
        pageKey = undefined;
        setMessage('');
        renderPageBadge();
      } else {
        let count = 0;
        if (paged) {
          count = Number(headers.get('X-Pdf-Pages'));
          if (mime !== 'image/png' || !Number.isSafeInteger(count) || count < next.page) throw new Error('课件页数或图片格式无效');
        } else if (!imageMime.test(mime)) throw new Error('课件图片格式无效');
        const url = URL.createObjectURL(blob);
        const image = new Image();
        image.className = 'study-media';
        image.alt = paged ? `${next.name}，第 ${next.page} 页` : next.name;
        image.draggable = false;
        try {
          await new Promise((resolve, reject) => {
            image.addEventListener('load', resolve, { once: true });
            image.addEventListener('error', () => reject(new Error('课件图片无法解码')), { once: true });
            image.src = url;
          });
        } catch (error) {
          URL.revokeObjectURL(url);
          throw error;
        }
        if (!current()) { URL.revokeObjectURL(url); return; }
        clearStage();
        objectUrl = url;
        stage.append(image);
        hasContent = true;
        loadedKind = next.kind;
        pageCount = paged ? count : 0;
        shownPage = next.page;
        pageKey = paged ? next.page : undefined;
        if (paged) pageRetries = 0;
        setMessage('');
        renderPageBadge();
      }
    } catch (error) {
      if (!current()) return;
      handleError(next, error);
    } finally {
      if (pending?.controller === controller) pending = null;
    }
  }

  function sync() {
    if (!desktop) return;
    const next = latest;
    if (!next) {
      if (!idle) showIdle();
      return;
    }
    idle = false;
    if (selected && next.id === selected.id && next.kind === selected.kind) {
      const paged = next.kind === 'pdf' || next.kind === 'word';
      if (paged) {
        if (next.viewable && pageKey !== next.page && pending?.page !== next.page) void load(next);
      } else if (next.kind === 'ppt' && ppt && next.page !== shownPage) {
        shownPage = next.page;
        ppt.page(next.page);
        renderPageBadge();
      }
      return;
    }
    start(next);
  }

  function apply(value) {
    latest = normalize(value);
    sync();
  }

  function revoke() {
    version += 1;
    latest = null;
    selected = undefined;
    if (!desktop) { suspend(); idle = true; return; }
    showIdle();
  }

  function setDesktop(enabled) {
    if (desktop === enabled) return;
    desktop = enabled;
    if (!desktop) { suspend(); return; }
    sync();
  }

  retry.addEventListener('click', () => {
    if (!selected || !desktop) return;
    retry.hidden = true;
    if (!selected.viewable || !viewableKinds.has(selected.kind)) return;
    pageRetries = 0;
    void load(selected);
  });

  return { get version() { return version; }, apply, revoke, setDesktop };
}
