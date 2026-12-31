const titleLimit = 120;
const bodyLimit = 4000;
const submittedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });

function status(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

export function setupClasswork({ saved, remember, request, messageId, closeEntry, onPaused, refresh, openPanel, RequestError, uuidPattern, onTabBadge }) {
  const element = id => document.getElementById('classwork' + (id ? '-' + id : ''));
  const panel = element();
  const boundContent = element('bound');
  const assignmentsSection = element('assignments');
  const assignmentsHeading = element('assignments-heading');
  const assignmentsCount = element('assignments-count');
  const assignmentList = element('assignment-list');
  const submission = element('submit');
  const question = element('question');
  const questionTitle = element('question-title');
  const questionInstructions = element('question-instructions');
  const titleField = element('title-field');
  const title = element('title');
  const body = element('body');
  const draftChange = element('draft-change');
  const draftNotice = element('draft-notice');
  const useDraft = element('use-draft');
  const clearDraft = element('clear-draft');
  const submitButton = element('submit-button');
  const pendingNotice = element('pending');
  const actionStatus = element('status');
  const listStatus = element('list-status');
  const list = element('list');
  const retryList = element('list-retry');
  const pages = element('pages');
  const previous = element('previous');
  const next = element('next');
  const pageNumber = element('page-number');
  // 新作业提醒与入口徽标：与作业状态同源，学生任何页面都能看到待提交数量。
  const alertBox = document.getElementById('classwork-alert');
  const alertText = document.getElementById('classwork-alert-text');
  const alertOpen = document.getElementById('classwork-alert-open');
  const alertClose = document.getElementById('classwork-alert-close');
  const openBadge = document.getElementById('classwork-open-badge');
  const openHint = document.getElementById('classwork-open-hint');
  const mineValue = document.getElementById('classwork-mine-value');
  const tabBadge = document.getElementById('tab-class-badge');

  const validDraft = (draftTitle, draftBody) => typeof draftTitle === 'string' && typeof draftBody === 'string' &&
    draftTitle.length <= titleLimit && draftBody.length <= bodyLimit && !!draftTitle.trim() && !!draftBody.trim();
  const validId = value => typeof value === 'string' && uuidPattern.test(value);
  const validPublication = item => item && typeof item === 'object' && validId(item.id) &&
    validDraft(item.title, item.instructions) && Number.isSafeInteger(item.publishedAt);
  const oldPending = saved?.pending;
  let pending = validId(oldPending?.id) && validDraft(oldPending.title, oldPending.body) &&
    (oldPending.publicationId === undefined || validId(oldPending.publicationId)) ? oldPending : null;
  const savedTitle = typeof saved?.title === 'string' ? saved.title.slice(0, titleLimit) : '';
  const savedPublicationId = validId(saved?.publicationId) ? saved.publicationId : null;
  title.value = pending && !pending.publicationId ? pending.title : savedTitle;
  body.value = pending?.body ?? (typeof saved?.body === 'string' ? saved.body.slice(0, bodyLimit) : '');
  let draftPublicationId = pending ? pending.publicationId ?? null : savedPublicationId;

  let accessVersion = 0;
  let enabled = false;
  let bound = false;
  let phase = null;
  let publications = [];
  let submittedIds = new Set();
  let selectedId = null;
  let seeded = false;
  const alertedIds = new Set();
  let alertTimer = 0;
  let assignmentSignature = '';
  let checkingPublication = false;
  let action = null;
  let listing = null;
  let page = null;
  let wantedPage = 1;

  const selected = () => publications.find(item => item.id === selectedId) ?? null;
  // 课间休息不接收提交：只有上课中（running）可提交作业，草稿保留到恢复上课。
  const writable = () => enabled && phase === 'running' && !action;
  const publicationId = () => selected()?.id ?? null;
  const hasDraft = () => !!(title.value || body.value);
  const previousDraft = () => hasDraft() && draftPublicationId !== publicationId();
  const submissionTitle = () => selected()?.title ?? title.value;
  const pendingCount = () => publications.filter(item => !submittedIds.has(item.id)).length;
  const canSubmit = () => writable() && bound && (!!pending ||
    (!checkingPublication && !previousDraft() && validDraft(submissionTitle(), body.value)));

  function defaultSelection(listItems) {
    return (listItems.find(item => !submittedIds.has(item.id)) ?? listItems[0])?.id ?? null;
  }

  function hideAlert() {
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = 0;
    if (alertBox) alertBox.hidden = true;
  }

  function showAlert(fresh) {
    if (!alertBox || !alertText || !fresh.length) return;
    const latest = fresh[0];
    alertText.textContent = fresh.length > 1
      ? `「${latest.title}」等 ${fresh.length} 条新作业已发布，请尽快完成并提交。`
      : `「${latest.title}」已发布，请尽快完成并提交。`;
    alertBox.hidden = false;
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = window.setTimeout(hideAlert, 15_000);
  }

  /** 题目区：有在发作业时展示当前选中的题目与要求并锁定标题；没有题目时回到自由填写。 */
  function paintQuestion() {
    const current = selected();
    question.hidden = !current;
    questionTitle.textContent = current?.title ?? '';
    questionInstructions.textContent = current?.instructions ?? '';
    titleField.hidden = title.disabled = !!current;
  }

  function paintBadges() {
    const pendingTotal = enabled ? pendingCount() : 0;
    if (openBadge) {
      openBadge.textContent = String(pendingTotal);
      openBadge.hidden = pendingTotal === 0;
    }
    if (openHint) openHint.textContent = pendingTotal ? `${pendingTotal} 条待提交` : '查看要求并提交本次作业';
    if (mineValue) mineValue.textContent = pendingTotal ? `${pendingTotal} 条待提交` : '去提交';
    if (typeof onTabBadge === 'function') onTabBadge(pendingTotal);
    else if (tabBadge) {
      tabBadge.textContent = String(pendingTotal);
      tabBadge.hidden = pendingTotal === 0;
    }
  }

  function paintAssignments(force = false) {
    if (!assignmentsSection || !assignmentList) return;
    const signature = [
      publications.map(item => `${item.id}:${submittedIds.has(item.id) ? '1' : '0'}:${item.id === selectedId ? 's' : ''}`).join('|'),
      enabled ? '1' : '0', bound ? '1' : '0', phase ?? '', action ? '1' : '0', pending ? 'p' : '',
    ].join('\u0001');
    if (!force && signature === assignmentSignature) return;
    assignmentSignature = signature;
    const current = selected();
    const pendingTotal = pendingCount();
    assignmentsSection.hidden = !publications.length;
    if (!publications.length) {
      assignmentList.replaceChildren();
      return;
    }
    if (assignmentsHeading) assignmentsHeading.textContent = `本场作业 · ${publications.length} 条`;
    if (assignmentsCount) {
      assignmentsCount.textContent = pendingTotal ? `${pendingTotal} 条待提交` : '全部已提交';
      assignmentsCount.hidden = false;
      assignmentsCount.dataset.done = pendingTotal ? 'false' : 'true';
    }
    const items = document.createDocumentFragment();
    for (const item of publications) {
      const submitted = submittedIds.has(item.id);
      const active = current?.id === item.id;
      const li = document.createElement('li');
      li.className = 'classwork-assignment-item';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'classwork-assignment-card'
        + (active ? ' is-selected' : '') + (submitted ? ' is-submitted' : '');
      button.dataset.publicationId = item.id;
      button.dataset.state = submitted ? 'submitted' : 'pending';
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.disabled = !enabled || !bound || !!action;
      const top = document.createElement('span');
      top.className = 'classwork-assignment-top';
      const name = document.createElement('b');
      name.className = 'classwork-assignment-title';
      name.textContent = item.title;
      const state = document.createElement('span');
      state.className = 'classwork-assignment-state';
      state.textContent = submitted ? '已提交' : '待提交';
      top.append(name, state);
      const hint = document.createElement('span');
      hint.className = 'classwork-assignment-instructions';
      hint.textContent = item.instructions;
      button.append(top, hint);
      button.addEventListener('click', () => selectPublication(item.id));
      li.append(button);
      items.append(li);
    }
    assignmentList.replaceChildren(items);
  }

  function selectPublication(id) {
    if (!enabled || !bound || action || publications.every(item => item.id !== id)) return;
    if (selectedId === id) return;
    if (pending && pending.publicationId !== id) {
      status(actionStatus, '请先完成当前作业的提交或重试。');
      return;
    }
    selectedId = id;
    paintQuestion();
    status(actionStatus, '');
    render();
  }

  function render() {
    const canEdit = writable() && !pending && !checkingPublication;
    const needsDraftChoice = bound && !pending && !checkingPublication && previousDraft();
    panel.hidden = !enabled;
    boundContent.hidden = !bound;
    if (!bound) status(actionStatus, '请先在「我的身份」中选择学生档案。');
    else if (phase === 'paused' && !action) {
      status(actionStatus, '课间休息中，上课后可提交作业；已填写的草稿会保留。');
    }
    draftChange.hidden = !needsDraftChoice;
    if (needsDraftChoice) {
      draftNotice.textContent = selected() ? '已保留原作业草稿，可将正文用于当前题目。'
        : '已保留原题草稿，可继续自由填写。';
      useDraft.textContent = selected() ? '用于当前题目' : '继续自由填写';
    }
    useDraft.disabled = clearDraft.disabled = !canEdit;
    status(pendingNotice, pending && !action ? `「${pending.title}」提交结果待确认，重试会核对同一次提交。` : '');
    title.readOnly = body.readOnly = !canEdit || needsDraftChoice;
    submitButton.disabled = !canSubmit();
    submitButton.textContent = action?.kind === 'submit' ? '正在提交…'
      : pending ? '重试提交作业'
        : selected() && submittedIds.has(selected().id) ? '再次提交作业' : '提交作业';
    const pageCount = page ? Math.ceil(page.total / page.pageSize) : 0;
    pages.hidden = !page || (pageCount <= 1 && page.page <= 1);
    previous.disabled = !!listing || !page || page.page <= 1;
    next.disabled = !!listing || !page || page.page >= pageCount;
    pageNumber.textContent = page && !pages.hidden ? `第 ${page.page} / ${pageCount} 页` : '';
    paintAssignments();
    paintBadges();
  }

  function clearList() {
    listing?.abort();
    listing = null;
    page = null;
    wantedPage = 1;
    list.replaceChildren();
    retryList.hidden = true;
    status(listStatus, '');
  }

  function revoke(restoreFocus = true) {
    accessVersion += 1;
    if (!enabled) {
      hideAlert();
      paintBadges();
      return;
    }
    const focused = panel.contains(document.activeElement);
    enabled = false;
    bound = false;
    phase = null;
    publications = [];
    submittedIds = new Set();
    selectedId = null;
    seeded = false;
    alertedIds.clear();
    assignmentSignature = '';
    hideAlert();
    paintQuestion();
    checkingPublication = false;
    action?.controller.abort();
    action = null;
    clearList();
    status(actionStatus, '');
    render();
    if (focused && restoreFocus) document.getElementById('connection-status').focus({ preventScroll: true });
  }

  function apply(snapshot, nextPhase) {
    if (typeof snapshot?.bound !== 'boolean') return revoke();
    const nextList = Array.isArray(snapshot.publications) ? snapshot.publications
      : (snapshot.publication ? [snapshot.publication] : []);
    if (!Array.isArray(nextList) || nextList.some(item => !validPublication(item))) return revoke();
    const nextSubmitted = new Set((Array.isArray(snapshot.submittedPublicationIds) ? snapshot.submittedPublicationIds : [])
      .filter(validId));
    // 已提交但题目已撤回的历史编号保留在集合里不影响待提交计算。
    const beforeIds = new Set(publications.map(item => item.id));
    const fresh = snapshot.bound ? nextList.filter(item => !beforeIds.has(item.id)) : [];
    if (!snapshot.bound && (hasDraft() || pending)) {
      if (action?.kind === 'submit') {
        action.controller.abort();
        action = null;
      }
      title.value = body.value = '';
      pending = draftPublicationId = null;
      remember();
    }
    const changed = !enabled || bound !== snapshot.bound;
    enabled = true;
    phase = nextPhase;
    bound = snapshot.bound;
    publications = nextList;
    submittedIds = snapshot.bound ? nextSubmitted : new Set();
    if (!publications.some(item => item.id === selectedId)) selectedId = defaultSelection(publications);
    if (selectedId && !draftPublicationId) draftPublicationId = selectedId;
    paintQuestion();

    // 首次同步把已有作业记为已见（只更新待提交徽标，不弹提醒）；之后新发布的才提醒。
    if (!seeded) {
      for (const item of publications) alertedIds.add(item.id);
      seeded = true;
    } else {
      const unseen = fresh.filter(item => !alertedIds.has(item.id));
      for (const item of publications) alertedIds.add(item.id);
      if (bound && nextPhase === 'running' && unseen.length) {
        showAlert(unseen.filter(item => !submittedIds.has(item.id)));
      }
    }

    if (checkingPublication) status(actionStatus, '');
    checkingPublication = false;
    if (changed) {
      clearList();
      status(actionStatus, '');
    }
    render();
    if (changed && bound) void loadPage(1);
  }

  function handleAccessError(error) {
    if (!(error instanceof RequestError)) return false;
    if (error.status === 401 || error.status === 410) closeEntry();
    else if (error.status === 403 && error.code === 'CLASSWORK_UNBOUND') {
      accessVersion += 1;
      apply({ bound: false }, phase);
      status(actionStatus, '请先在「我的身份」中选择学生档案。');
      void refresh();
    } else if (error.status === 403 || error.code === 'CLASSWORK_DISABLED') {
      revoke();
      void refresh();
    } else return false;
    return true;
  }

  async function loadPage(number) {
    if (!enabled || !bound) return;
    listing?.abort();
    const controller = new AbortController();
    listing = controller;
    wantedPage = number;
    retryList.hidden = true;
    status(listStatus, '正在读取作业…');
    render();
    try {
      const result = await request('classwork?page=' + number, undefined, { controller });
      if (listing !== controller) return;
      if (!Array.isArray(result.records) || !Number.isSafeInteger(result.total) || result.total < 0 ||
          result.page !== number || !Number.isSafeInteger(result.pageSize) || result.pageSize < 1 || result.records.length > result.pageSize) {
        throw new Error('作业列表响应无效');
      }
      const items = document.createDocumentFragment();
      for (const record of result.records) {
        if (typeof record.title !== 'string' || typeof record.body !== 'string' || !Number.isFinite(record.submittedAt)) {
          throw new Error('作业记录响应无效');
        }
        const item = document.createElement('li');
        const heading = document.createElement('h4');
        const text = document.createElement('p');
        const time = document.createElement('time');
        heading.textContent = record.title;
        text.textContent = record.body;
        time.dateTime = new Date(record.submittedAt).toISOString();
        time.textContent = submittedTime.format(record.submittedAt);
        time.className = 'muted';
        item.append(heading, text, time);
        items.append(item);
      }
      page = result;
      list.replaceChildren(items);
      status(listStatus, result.records.length ? '' : '你还没有提交作业。');
    } catch (error) {
      if (listing !== controller || handleAccessError(error)) return;
      status(listStatus, error instanceof RequestError ? error.message : '无法读取作业，请重试。');
      retryList.hidden = false;
    } finally {
      if (listing === controller) {
        listing = null;
        render();
      }
    }
  }

  function begin(kind) {
    action = { kind, controller: new AbortController() };
    status(actionStatus, '');
    render();
    return action;
  }

  function finish(current) {
    if (action !== current) return;
    action = null;
    render();
  }

  submission.addEventListener('submit', async event => {
    event.preventDefault();
    if (!canSubmit()) return;
    const retry = !!pending;
    const sent = pending ??= { id: messageId(), title: submissionTitle(), body: body.value,
      ...(selected() ? { publicationId: selected().id } : {}) };
    remember();
    const current = begin('submit');
    try {
      const result = await request('classwork', {
        clientSubmissionId: sent.id, title: sent.title, body: sent.body,
        ...(sent.publicationId ? { publicationId: sent.publicationId } : {}),
      }, { controller: current.controller });
      if (action !== current) return;
      if (typeof result.id !== 'string' || !result.id) throw new Error('提交回执无效');
      title.value = body.value = '';
      pending = null;
      if (sent.publicationId) submittedIds.add(sent.publicationId);
      // 提交完成后自动切到下一条待提交作业，学生可以连续完成多条。
      const nextPending = publications.find(item => !submittedIds.has(item.id));
      if (nextPending) selectedId = nextPending.id;
      draftPublicationId = publicationId();
      paintQuestion();
      remember();
      const remaining = pendingCount();
      status(actionStatus, remaining ? `作业已提交，还有 ${remaining} 条待提交。` : '作业已提交。');
      render();
      void loadPage(1);
    } catch (error) {
      if (action !== current) return;
      if (error instanceof RequestError && error.code === 'CLASSWORK_PUBLICATION_CHANGED') {
        pending = null;
        draftPublicationId = sent.publicationId ?? null;
        accessVersion += 1;
        checkingPublication = true;
        remember();
        status(actionStatus, '作业题目已变更，草稿已保留。正在读取当前题目。');
        void refresh();
        return;
      }
      if (error instanceof RequestError && (error.status === 400 ||
          (error.status === 409 && error.code !== 'INTERACTION_PAUSED') || (!retry && error.status >= 400 && error.status < 500))) {
        pending = null;
        remember();
      }
      if (handleAccessError(error)) return;
      if (error instanceof RequestError && error.code === 'INTERACTION_PAUSED') onPaused();
      status(actionStatus, error instanceof RequestError && error.status < 500 ? error.message : '未收到提交结果，草稿已保留。');
    } finally {
      finish(current);
    }
  });

  for (const field of [title, body]) field.addEventListener('input', () => {
    if (!field.readOnly && !field.disabled) draftPublicationId = publicationId();
    remember();
    status(actionStatus, '');
    render();
  });
  function resolveDraft(clear) {
    if (!writable() || !bound || pending || checkingPublication || !previousDraft()) return;
    if (clear) title.value = body.value = '';
    draftPublicationId = publicationId();
    status(actionStatus, '');
    remember();
    render();
    (selected() ? body : title).focus();
  }
  useDraft.addEventListener('click', () => resolveDraft(false));
  clearDraft.addEventListener('click', () => resolveDraft(true));
  retryList.addEventListener('click', () => void loadPage(wantedPage));
  previous.addEventListener('click', () => void loadPage(page.page - 1));
  next.addEventListener('click', () => void loadPage(page.page + 1));
  alertOpen?.addEventListener('click', () => {
    hideAlert();
    // 提醒点击直达最近一条待提交作业：先选中再打开抽屉。
    const firstPending = publications.find(item => !submittedIds.has(item.id));
    if (firstPending) selectPublication(firstPending.id);
    if (typeof openPanel === 'function') openPanel();
  });
  alertClose?.addEventListener('click', hideAlert);

  return {
    apply, revoke,
    pause() {
      if (!enabled) return;
      accessVersion += 1;
      phase = 'paused';
      render();
    },
    get version() { return accessVersion; },
    draft: () => hasDraft() || pending ? { title: title.value, body: body.value, pending,
      ...(draftPublicationId ? { publicationId: draftPublicationId } : {}) } : undefined,
  };
}
