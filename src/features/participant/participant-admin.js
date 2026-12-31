function status(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

/**
 * 管理员发布作业卡面板：与 classwork 共用同一份持久化作业卡，支持一场连续发布多条。
 * isAdmin 完全由服务端下发，前端只据此显示入口；所有写操作服务端再次校验角色。
 */
export function setupAdmin({ request, closeEntry, refresh, onPaused, RequestError }) {
  const element = id => document.getElementById('admin' + (id ? '-' + id : ''));
  // 发布面板 dialog 的完整 id 是 admin-sidebar，不能用裸前缀 'admin'。
  // 早期用不传参的拼接函数取面板会恒得到 null，令 apply/revoke 每次 refresh 抛错，
  // 连带底部三个功能按钮被 revoke 隐藏、管理员入口始终出不来。回归见 participant-page.test.ts。
  const panel = document.getElementById('admin-sidebar');
  const form = element('form');
  const title = element('title');
  const instructions = element('instructions');
  const publishButton = element('publish');
  const currentSection = element('current');
  const publicationList = element('publication-list');
  const actionStatus = element('status');

  let enabled = false;
  let phase = null;
  let publications = [];
  let action = null;
  let withdrawingId = null;
  let version = 0;
  let reading = null;

  // 课间休息不接收写入：只有上课中（running）可发布/撤回作业卡，休息时保留已填题目。
  const writable = () => enabled && phase === 'running' && !action;
  const validPublication = item => item && typeof item === 'object' &&
    typeof item.id === 'string' && typeof item.title === 'string' && typeof item.instructions === 'string';

  function render() {
    const items = publications.filter(validPublication);
    currentSection.hidden = items.length === 0;
    if (items.length) {
      const fragment = document.createDocumentFragment();
      for (const item of items) {
        const li = document.createElement('li');
        li.className = 'admin-publication';
        const heading = document.createElement('div');
        heading.className = 'admin-publication-head';
        const name = document.createElement('h4');
        name.textContent = item.title;
        const withdraw = document.createElement('button');
        withdraw.type = 'button';
        withdraw.className = 'admin-publication-withdraw';
        withdraw.dataset.withdraw = item.id;
        withdraw.disabled = !writable();
        withdraw.textContent = action === 'withdraw' && withdrawingId === item.id ? '正在撤回…' : '撤回';
        withdraw.setAttribute('aria-label', `撤回作业卡「${item.title}」`);
        heading.append(name, withdraw);
        const body = document.createElement('p');
        body.textContent = item.instructions;
        li.append(heading, body);
        fragment.append(li);
      }
      publicationList.replaceChildren(fragment);
    } else if (publicationList) {
      publicationList.replaceChildren();
    }
    const busy = !!action;
    title.readOnly = instructions.readOnly = busy;
    publishButton.disabled = !writable() || !title.value.trim() || !instructions.value.trim();
    publishButton.textContent = action === 'publish' ? '正在发布…'
      : items.length ? '再发布一条作业' : '发布作业';
  }

  function setPublications(result) {
    const list = Array.isArray(result?.publications) ? result.publications
      : (result?.publication ? [result.publication] : []);
    publications = list.filter(validPublication);
  }

  async function readPublication() {
    if (!enabled) return;
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    try {
      const result = await request('classwork/publication', undefined, { controller, method: 'GET' });
      if (reading !== controller || !enabled) return;
      setPublications(result);
      status(actionStatus, '');
    } catch (error) {
      if (reading !== controller || !enabled) return;
      if (error instanceof RequestError && (error.status === 401 || error.status === 410)) { closeEntry(); return; }
      if (error instanceof RequestError && [403, 404].includes(error.status)) publications = [];
      else status(actionStatus, error instanceof RequestError ? error.message : '无法读取当前作业卡。');
    } finally {
      if (reading === controller) render();
    }
  }

  function apply(isAdmin, nextPhase) {
    const wasEnabled = enabled;
    const previousPhase = phase;
    enabled = !!isAdmin;
    phase = nextPhase;
    if (!enabled) {
      version += 1;
      reading?.abort();
      reading = null;
      publications = [];
      if (panel.open) panel.close();
      return;
    }
    if (!wasEnabled && panel.open) void readPublication();
    else if (panel.open && !reading) void readPublication();
    if (nextPhase === 'paused' && previousPhase !== 'paused' && panel.open) {
      status(actionStatus, '课间休息中，上课后可再发布或撤回。');
    } else if (previousPhase === 'paused' && nextPhase === 'running'
        && actionStatus.textContent === '课间休息中，上课后可再发布或撤回。') {
      status(actionStatus, '');
    }
    render();
  }

  function revoke() {
    version += 1;
    enabled = false;
    phase = null;
    reading?.abort();
    reading = null;
    publications = [];
    action = null;
    withdrawingId = null;
    status(actionStatus, '');
    if (panel.open) panel.close();
    render();
  }

  function opened() {
    if (enabled) void readPublication();
  }

  async function publish(event) {
    event.preventDefault();
    if (!writable() || !title.value.trim() || !instructions.value.trim()) return;
    const sent = { title: title.value.trim(), instructions: instructions.value.trim() };
    action = 'publish';
    status(actionStatus, '');
    render();
    try {
      const result = await request('classwork/publication', sent, { method: 'POST' });
      setPublications(result);
      title.value = instructions.value = '';
      status(actionStatus, '作业卡已发布，学生端将收到新作业提醒。');
      void refresh();
    } catch (error) {
      if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') onPaused();
      status(actionStatus, error instanceof RequestError ? error.message : '未收到发布结果，请重试。');
    } finally {
      action = null;
      render();
    }
  }

  async function withdraw(publicationId) {
    if (!writable() || !publications.some(item => item.id === publicationId)) return;
    action = 'withdraw';
    withdrawingId = publicationId;
    status(actionStatus, '');
    render();
    try {
      const result = await request('classwork/publication', { publicationId }, { method: 'DELETE' });
      setPublications(result);
      status(actionStatus, '作业卡已撤回。');
      void refresh();
    } catch (error) {
      if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') onPaused();
      status(actionStatus, error instanceof RequestError ? error.message : '未收到撤回结果，请重试。');
    } finally {
      action = null;
      withdrawingId = null;
      render();
    }
  }

  form.addEventListener('submit', event => void publish(event));
  publicationList?.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('[data-withdraw]') : null;
    if (!button) return;
    const id = button.getAttribute('data-withdraw');
    if (id) void withdraw(id);
  });
  title.addEventListener('input', () => { status(actionStatus, ''); render(); });
  instructions.addEventListener('input', () => { status(actionStatus, ''); render(); });

  return {
    apply, revoke,
    open() {
      if (!enabled || panel.open) return;
      panel.showModal();
      panel.querySelector('.panel-close')?.focus({ preventScroll: true });
      opened();
    },
    opened,
    get version() { return version; },
  };
}
