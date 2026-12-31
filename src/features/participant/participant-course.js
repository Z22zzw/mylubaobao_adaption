const imageMime = /^image\/(png|jpeg|gif|webp)$/i;
const videoMime = new Set(['video/mp4', 'video/webm']);
const courseKinds = new Set(['image', 'pdf', 'word', 'text', 'video']);
// 与 contracts/assets.ts 的 maxAssetBytes 保持一致：服务端允许上传的视频，手机端就要能拉下来。
const videoMaxBytes = 150 * 1024 * 1024;
const videoDriftSeconds = 0.8;
const videoDiscontinuitySeconds = 0.35;

function isPagedCourse(kind) {
  return kind === 'pdf' || kind === 'word';
}

function positionAt(playback, now) {
  return playback.position + (playback.playing ? (now - playback.observedAt) / 1000 : 0);
}

export function setupCourse({ request, canRead, closeEntry, refresh, RequestError, uuidPattern, connectionStatus }) {
  const card = document.getElementById('course');
  const name = document.getElementById('course-name');
  const status = document.getElementById('course-status');
  const image = document.getElementById('course-image');
  const text = document.getElementById('course-text');
  const video = document.getElementById('course-video');
  const videoActions = document.getElementById('course-video-actions');
  const videoSound = document.getElementById('course-video-sound');
  const videoPlay = document.getElementById('course-video-play');
  const retry = document.getElementById('course-retry');
  const pageNumber = document.getElementById('course-page-number');
  // 手机端不再展示会议课件；缺少挂载点时提供无操作实现。
  if (!card || !name || !status || !image || !text || !video) return { version: 0, revoke() {}, apply() {} };
  let version = 0;
  let selected;
  let pending = null;
  let objectUrl = null;
  let page = 1;
  let pageCount = 0;
  let pageRevision;
  let refreshAfterPageChange = false;
  let retriedPageChange = false;
  let playback = { position: 0, playing: false, observedAt: 0 };
  let playbackAttempt = 0;
  let playPending = false;
  let playBlocked = false;

  function clearContent() {
    image.hidden = text.hidden = true;
    image.removeAttribute('src');
    image.alt = text.textContent = '';
    playbackAttempt += 1;
    playPending = playBlocked = false;
    video.hidden = videoActions.hidden = videoPlay.hidden = true;
    if (video.hasAttribute('src')) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    video.removeAttribute('aria-label');
    setSound(false);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }

  function showStatus(message) {
    status.textContent = message;
    status.hidden = !message;
  }

  function renderPageNumber() {
    pageNumber.hidden = !pageCount;
    pageNumber.textContent = pageCount ? `第 ${page} / ${pageCount} 页` : '';
  }

  function revoke(restoreFocus = true) {
    version += 1;
    const moveFocus = restoreFocus && card.contains(document.activeElement);
    selected = undefined;
    pending?.abort();
    pending = null;
    clearContent();
    card.hidden = name.hidden = retry.hidden = true;
    name.textContent = '';
    page = 1;
    pageCount = 0;
    pageRevision = undefined;
    refreshAfterPageChange = retriedPageChange = false;
    playback = { position: 0, playing: false, observedAt: 0 };
    renderPageNumber();
    showStatus('');
    if (moveFocus) connectionStatus.focus({ preventScroll: true });
  }

  function canPresent() {
    return !document.hidden && navigator.onLine && canRead();
  }

  function setSound(enabled) {
    video.muted = !enabled;
    videoSound.setAttribute('aria-pressed', String(enabled));
    videoSound.textContent = enabled ? '关闭声音' : '开启声音';
  }

  function setPlayBlocked(blocked) {
    playBlocked = blocked;
    if (!blocked && document.activeElement === videoPlay) videoSound.focus({ preventScroll: true });
    videoPlay.hidden = !blocked;
    showStatus(blocked ? '浏览器阻止了自动播放，请点按允许播放。' : '');
  }

  function failVideo() {
    if (videoActions.contains(document.activeElement)) name.focus({ preventScroll: true });
    clearContent();
    showStatus('无法播放视频，请重试或联系主持人。');
    retry.hidden = false;
  }

  function syncVideo(gesture = false, reposition = false) {
    if (selected?.kind !== 'video' || video.hidden || !canPresent() || video.readyState < 1) return;
    const position = Math.min(video.duration || Infinity, positionAt(playback, performance.now()));
    const atEnd = (Number.isFinite(video.duration) && position >= video.duration) ||
      (video.ended && position >= video.currentTime - 0.04);
    if (!playback.playing || atEnd) {
      if (!video.paused || playPending) {
        playbackAttempt += 1;
        playPending = false;
        video.pause();
      }
      if (playBlocked) setPlayBlocked(false);
    }
    const tolerance = reposition || !playback.playing || atEnd ? 0.04 : videoDriftSeconds;
    if (Math.abs(video.currentTime - position) > tolerance) video.currentTime = position;
    if (!playback.playing || atEnd || !video.paused || playPending || (playBlocked && !gesture)) return;
    const attempt = ++playbackAttempt;
    playPending = true;
    void video.play().then(() => {
      if (attempt === playbackAttempt && canPresent()) setPlayBlocked(false);
    }, error => {
      if (attempt !== playbackAttempt || !canPresent()) return;
      if (error.name === 'NotAllowedError') {
        setSound(false);
        setPlayBlocked(true);
      } else if (error.name !== 'AbortError') failVideo();
    }).finally(() => {
      if (attempt === playbackAttempt) playPending = false;
    });
  }

  function waitForVideo(signal) {
    return new Promise((resolve, reject) => {
      const listeners = new AbortController();
      function finish(error) {
        listeners.abort();
        signal.removeEventListener('abort', cancel);
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      }
      const cancel = () => finish(signal.reason);
      const timeout = setTimeout(() => finish(new Error('视频解码超时')), 10_000);
      video.addEventListener('loadedmetadata', () => finish(), { signal: listeners.signal });
      video.addEventListener('error', () => finish(new Error('无法解码视频')), { signal: listeners.signal });
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async function load(requestedPage) {
    if (!selected || pending || !canPresent()) return;
    const { id, kind, name: filename } = selected;
    const paged = isPagedCourse(kind);
    const controller = new AbortController();
    const current = () => pending === controller && canPresent();
    pending = controller;
    page = requestedPage;
    pageCount = 0;
    clearContent();
    if (document.activeElement === retry) name.focus({ preventScroll: true });
    retry.hidden = true;
    renderPageNumber();
    showStatus('正在读取课件…');

    try {
      const path = 'course/' + encodeURIComponent(id) + (paged ? '?page=' + page : '');
      // 视频上限已放开到 150 MiB，手机侧留足下载时间，否则大视频会被判成超时。
      const timeoutMs = paged ? (kind === 'word' ? 90_000 : 45_000) : (kind === 'video' ? 180_000 : 20_000);
      const { blob, headers } = await request(path, undefined, {
        controller, file: true, timeoutMs,
        maxFileBytes: kind === 'video' ? videoMaxBytes : undefined,
      });
      if (!current()) return;
      const mime = blob.type.split(';')[0].trim();
      if (kind === 'text') {
        if (mime !== 'text/plain') throw new Error('课件格式无效');
        const body = await blob.text();
        if (!current()) return;
        text.textContent = body;
        text.hidden = false;
      } else if (kind === 'video') {
        if (!videoMime.has(mime) || !blob.size) throw new Error('课件视频格式无效');
        objectUrl = URL.createObjectURL(blob);
        video.setAttribute('aria-label', filename);
        const ready = waitForVideo(controller.signal);
        video.src = objectUrl;
        await ready;
        if (!current()) return;
        video.hidden = videoActions.hidden = false;
      } else {
        let count = 0;
        if (paged) {
          count = Number(headers.get('X-Pdf-Pages'));
          if (mime !== 'image/png' || !Number.isSafeInteger(count) || count < requestedPage) throw new Error('课件页数或图片格式无效');
        } else if (!imageMime.test(mime)) throw new Error('课件图片格式无效');
        objectUrl = URL.createObjectURL(blob);
        image.alt = paged ? `${filename}，第 ${requestedPage} 页` : filename;
        image.src = objectUrl;
        await image.decode();
        if (!current()) return;
        pageCount = count;
        image.hidden = false;
        renderPageNumber();
      }
      showStatus('');
      if (kind === 'video') syncVideo(false, true);
    } catch (error) {
      if (!current()) return;
      clearContent();
      if (error instanceof RequestError && [401, 410].includes(error.status)) closeEntry();
      else if (error instanceof RequestError && (error.status === 403 || error.code === 'COURSE_UNAVAILABLE')) {
        revoke();
        void refresh();
      } else if (error instanceof RequestError && error.code === 'PDF_PAGE_CHANGED') {
        refreshAfterPageChange = !retriedPageChange;
        showStatus(refreshAfterPageChange ? '正在同步主持人页码…' : '页码正在变化，请稍后重试。');
        retry.hidden = refreshAfterPageChange;
        void refresh();
      } else {
        showStatus(error instanceof RequestError ? error.message
          : kind === 'video' ? '无法读取视频，请重试或联系主持人。' : '无法读取课件，请重试。');
        retry.hidden = false;
      }
    } finally {
      if (pending === controller) pending = null;
    }
  }

  function apply(value, videoPlayback, pdfPage, pdfPageRevision) {
    if (value !== null && !(value && typeof value.id === 'string' && uuidPattern.test(value.id) &&
        typeof value.name === 'string' && courseKinds.has(value.kind))) {
      if (selected !== undefined) revoke();
      return;
    }
    if (!canPresent()) return;
    const paged = isPagedCourse(value?.kind);
    const nextPage = paged && Number.isSafeInteger(pdfPage) && pdfPage > 0 ? pdfPage : 1;
    if (value?.id === selected?.id && value?.kind === selected?.kind &&
        value?.name === selected?.name && selected !== undefined) {
      if (value?.kind === 'video') updatePlayback(videoPlayback);
      else if (paged) applyPage(nextPage, pdfPageRevision);
      return;
    }
    const focusInCard = card.contains(document.activeElement);
    revoke(false);
    selected = value;
    card.hidden = false;
    if (value === null) {
      if (focusInCard) connectionStatus.focus({ preventScroll: true });
      showStatus('当前没有可查看的课件。');
      return;
    }
    name.textContent = value.name;
    name.hidden = false;
    if (focusInCard) name.focus({ preventScroll: true });
    if (value.kind === 'video') updatePlayback(videoPlayback);
    if (paged) pageRevision = pdfPageRevision;
    void load(nextPage);
  }

  function applyPage(nextPage, revision) {
    const changed = nextPage !== page || revision !== pageRevision;
    if (!changed && !refreshAfterPageChange) return;
    pageRevision = revision;
    retriedPageChange = !changed;
    refreshAfterPageChange = false;
    pending?.abort();
    pending = null;
    void load(nextPage);
  }

  function updatePlayback(value) {
    const valid = Number.isFinite(value?.position) && value.position >= 0 && typeof value.playing === 'boolean';
    const observedAt = performance.now();
    const position = valid ? value.position : 0;
    const playing = valid && value.playing;
    const reposition = playing !== playback.playing || Math.abs(position - positionAt(playback, observedAt)) > videoDiscontinuitySeconds;
    playback = { position, playing, observedAt };
    syncVideo(false, reposition);
  }

  retry.addEventListener('click', () => void load(page));
  video.addEventListener('error', () => { if (!video.hidden && canPresent()) failVideo(); });
  videoSound.addEventListener('click', () => {
    if (video.hidden || !canPresent()) return;
    setSound(video.muted);
    syncVideo(true);
  });
  videoPlay.addEventListener('click', () => syncVideo(true));

  return { get version() { return version; }, apply, revoke };
}
