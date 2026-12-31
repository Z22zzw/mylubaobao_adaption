const fields = [
  ['learned', '学｜学到了什么'],
  ['acquired', '习｜习得了什么'],
  ['reflection', '生｜学习感受'],
];
const fieldLength = 1_000;
const element = id => document.getElementById('learner-' + id);

function status(target, message) {
  target.textContent = message;
  target.hidden = !message;
}

function validValues(values) {
  return fields.every(([key]) => typeof values?.[key] === 'string' && values[key].length <= fieldLength) &&
    fields.some(([key]) => values[key].trim());
}

function validRecord(record) {
  return validValues(record?.values) && Number.isSafeInteger(record.revision) && record.revision > 0 &&
    Number.isSafeInteger(record.updatedAt) && Number.isFinite(new Date(record.updatedAt).getTime());
}

function showValues(target, values) {
  const rows = document.createDocumentFragment();
  for (const [key, label] of fields) {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const content = document.createElement('dd');
    term.textContent = label;
    content.textContent = values?.[key] || '未填写';
    row.append(term, content);
    rows.append(row);
  }
  target.replaceChildren(rows);
}

export function setupLearner({ setupSidebar, request, messageId, closeEntry, refresh, onPaused, RequestError }) {
  const form = element('form');
  const fieldGroup = element('fields');
  const inputs = fields.map(([key]) => [key, element(key)]);
  const profileStatus = element('profile-status');
  const entryStatus = element('status');
  const retry = element('profile-retry');
  const review = element('review');
  const reviewValues = element('review-values');
  const keepDraft = element('keep-draft');
  const submit = element('submit');
  let version = 0;
  let profileAllowed = false;
  let phase = null;
  let canEdit = false;
  let record;
  let draft = null;
  let pending = null;
  let profileRequest = null;
  let saveRequest = null;

  // 学习生是胶囊框里的常驻入口：同一个全屏面板既填写「学、习、生」也展示已保存内容。
  // 打开即读取可编辑表单（learner/profile），不再走旧的只读 learner 侧栏。
  const drawer = setupSidebar('learner', () => void loadProfile(), clearPanel, true);
  const profileDialog = drawer.dialog;
  const revision = () => record?.revision ?? null;
  const conflict = () => !!draft && !pending && record !== undefined && draft.expectedRevision !== revision();
  // 课间休息只读：「学、习、生」到上课中（running）才可编辑保存，草稿保留到恢复上课。
  const editable = () => profileAllowed && profileDialog.open &&
    phase === 'running' && canEdit &&
    record !== undefined && !profileRequest && !saveRequest;

  function renderProfile() {
    const writable = editable();
    const needsReview = conflict();
    form.hidden = !profileAllowed || !profileDialog.open;
    fieldGroup.hidden = record === undefined && !draft;
    review.hidden = !needsReview;
    keepDraft.disabled = !writable;
    for (const [, input] of inputs) input.readOnly = !writable || !!pending || needsReview;
    submit.disabled = !writable || needsReview || !validValues(draft?.values);
    submit.textContent = saveRequest ? '正在保存…' : pending ? '重试保存学习生' : '保存学习生';
  }

  function showInputValues(values) {
    for (const [key, input] of inputs) input.value = values?.[key] ?? '';
  }

  function updateDraft(values) {
    const changed = Object.keys(values).filter(key => values[key] !== (record?.values[key] ?? ''));
    draft = changed.length ? { expectedRevision: revision(), values, changed } : null;
  }

  function closeProfile(restoreFocus = false) {
    const focused = form.contains(document.activeElement);
    profileRequest?.abort();
    saveRequest?.abort();
    profileRequest = saveRequest = null;
    canEdit = false;
    record = undefined;
    form.hidden = fieldGroup.hidden = retry.hidden = review.hidden = true;
    status(entryStatus, '');
    showInputValues();
    reviewValues.replaceChildren();
    status(profileStatus, '');
    if (focused && restoreFocus && profileDialog.open) {
      document.getElementById('learner-title').focus({ preventScroll: true });
    }
  }

  function clearPanel() {
    closeProfile(false);
  }

  function denyProfile() {
    version += 1;
    profileAllowed = false;
    draft = pending = null;
    closeProfile(true);
  }

  function accessError(error, deny) {
    if (!(error instanceof RequestError)) return false;
    if (error.status === 401 || error.status === 410) { closeEntry(); return true; }
    if (error.status === 403 || error.status === 404) {
      // 常驻面板：入口不可用时留在面板内显示提示，不直接关闭（避免「点击闪退/空白」）。
      deny();
      status(entryStatus, error.status === 403
        ? '请先在「我的档案 → 我的身份」中绑定学生档案。'
        : '本场暂未开放学习生入口，请联系主持人开启。');
      void refresh();
    } else return false;
    return true;
  }

  async function loadProfile() {
    if (!profileAllowed || !profileDialog.open || profileRequest || saveRequest) return;
    const controller = new AbortController();
    profileRequest = controller;
    retry.hidden = true;
    status(entryStatus, '');
    status(profileStatus, '正在读取学习生作业…');
    renderProfile();
    try {
      const result = await request('learner/profile', undefined, { controller });
      if (profileRequest !== controller) return;
      if (typeof result.canEdit !== 'boolean' || (result.record !== null && !validRecord(result.record))) {
        throw new Error('学习生读取回执无效');
      }
      record = result.record;
      canEdit = result.canEdit;
      showInputValues(draft?.values ?? record?.values);
      if (conflict()) showValues(reviewValues, record?.values);
      else reviewValues.replaceChildren();
      status(profileStatus, conflict() ? '已保存的内容有更新。草稿已保留，请核对后再保存。'
        : pending ? '未收到上次保存确认，请重试同一次保存。'
          : phase === 'paused' ? '课间休息中，上课后可继续填写。' : '');
    } catch (error) {
      if (profileRequest !== controller || accessError(error, denyProfile)) return;
      status(profileStatus, '无法读取学习生作业，请重试。');
      retry.hidden = false;
    } finally {
      if (profileRequest === controller) {
        profileRequest = null;
        renderProfile();
      }
    }
  }

  for (const [, input] of inputs) input.addEventListener('input', () => {
    if (!editable() || pending || conflict()) return;
    updateDraft(Object.fromEntries(inputs.map(([key, input]) => [key, input.value])));
    status(profileStatus, '');
    renderProfile();
  });

  retry.addEventListener('click', () => void loadProfile());
  keepDraft.addEventListener('click', () => {
    if (!editable() || !conflict()) return;
    const values = Object.fromEntries(fields.map(([key]) => [key,
      draft.changed.includes(key) ? draft.values[key] : record?.values[key] ?? '',
    ]));
    updateDraft(values);
    showInputValues(values);
    reviewValues.replaceChildren();
    status(profileStatus, draft ? '草稿已保留，确认后可保存。' : '草稿内容已保存在当前版本。');
    renderProfile();
    inputs[0][1].focus({ preventScroll: true });
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!editable() || conflict() || !validValues(draft?.values)) return;
    pending ??= { requestId: messageId(), expectedRevision: draft.expectedRevision, values: draft.values };
    const controller = new AbortController();
    saveRequest = controller;
    let reload = false;
    status(profileStatus, '');
    renderProfile();
    try {
      const saved = await request('learner/profile', pending, { controller, method: 'PUT' });
      if (saveRequest !== controller) return;
      if (!validRecord(saved)) throw new Error('学习生保存回执无效');
      draft = pending = null;
      if (saved.revision >= (record?.revision ?? 0)) record = saved;
      showInputValues(record.values);
      status(profileStatus, '学习生作业已保存。');
    } catch (error) {
      if (saveRequest !== controller || accessError(error, denyProfile)) return;
      if (error instanceof RequestError && error.status >= 400 && error.status < 500) {
        pending = null;
        if (error.code === 'INTERACTION_PAUSED') onPaused();
        else if (error.status === 409) {
          record = undefined;
          reload = true;
        }
        status(profileStatus, error.message);
      } else status(profileStatus, '未收到保存确认，草稿已保留，请重试同一次保存。');
    } finally {
      if (saveRequest === controller) {
        saveRequest = null;
        renderProfile();
        if (reload) void loadProfile();
      }
    }
  });

  function suspend(restoreFocus = true) {
    version += 1;
    profileAllowed = false;
    phase = null;
    closeProfile(restoreFocus);
    drawer.revoke(restoreFocus);
  }

  return {
    get version() { return version; },
    openProfile: loadProfile,
    closeProfile,
    apply(allowProfile, sidebarStyle, nextPhase, triggerVisible) {
      const started = !profileAllowed && allowProfile;
      const previousPhase = phase;
      const resumed = previousPhase === 'paused' && nextPhase === 'running';
      phase = nextPhase;
      if (allowProfile) {
        profileAllowed = true;
        if (resumed && profileRequest) {
          profileRequest.abort();
          profileRequest = null;
        }
        if (started || resumed) void loadProfile();
      } else if (profileAllowed || draft) denyProfile();
      if (sidebarStyle) drawer.apply(sidebarStyle);
      // 底部学习生入口常驻：显隐只跟随连接状态，不再因 sidebarStyle 缺失而隐藏。
      if (triggerVisible !== undefined) drawer.trigger.hidden = !triggerVisible;
      if (nextPhase === 'paused' && previousPhase !== 'paused' && profileDialog.open) {
        status(profileStatus, '课间休息中，上课后可继续填写。');
      } else if (resumed && profileStatus.textContent === '课间休息中，上课后可继续填写。') {
        status(profileStatus, '');
      }
      renderProfile();
    },
    pause() {
      version += 1;
      phase = 'paused';
      renderProfile();
    },
    suspend,
    revoke(restoreFocus = true) {
      draft = pending = null;
      suspend(restoreFocus);
    },
  };
}
