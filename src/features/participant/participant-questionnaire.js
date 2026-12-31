/**
 * 手机端「问卷调查」：提醒条、入口徽标、抽屉内列表 / 作答 / 已提交只读回显 / 提交成功态。
 * 与随堂作业同构：apply(snapshot, phase) 由 /state 驱动，提交后不可修改（一人一份）。
 * 文案与交互按 docs/plans/2026-12-31-questionnaire-orchestration.md §2.6。
 *
 * 草稿：未提交的作答按问卷 id 存 localStorage（mylubaobao.questionnaire.draft.<id>），
 * 提交成功后清除；课间（paused）可填写不可提交，作答保留。
 */

const draftPrefix = 'mylubaobao.questionnaire.draft.';
const questionTypes = new Set(['single', 'multi', 'scale', 'text']);
const submittedTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

function status(element, message) {
  if (!element) return;
  element.textContent = message;
  element.hidden = !message;
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function readDraftRaw(qid) {
  try {
    const raw = localStorage.getItem(draftPrefix + qid);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeDraftRaw(qid, value) {
  try {
    if (value === null) localStorage.removeItem(draftPrefix + qid);
    else localStorage.setItem(draftPrefix + qid, JSON.stringify(value));
  } catch {
    /* 本机存储不可用：仅不保留草稿，不阻塞作答 */
  }
}

function estimateMinutes(count) {
  return Math.max(1, Math.round(count * 20 / 60));
}

function validDetail(detail) {
  return !!detail && typeof detail === 'object' &&
    typeof detail.id === 'string' && typeof detail.title === 'string' &&
    Array.isArray(detail.questions) && detail.questions.every(question =>
      question && typeof question.id === 'string' && typeof question.title === 'string' &&
      questionTypes.has(question.type) &&
      ((question.type !== 'single' && question.type !== 'multi') ||
        (Array.isArray(question.options) && question.options.every(option => typeof option === 'string'))));
}

/** 按题型校验并读取草稿：只接受与当前题面匹配的答案，忽略失效部分。 */
function readDraft(qid, detail) {
  const raw = readDraftRaw(qid);
  const stored = raw && typeof raw === 'object' && raw.answers && typeof raw.answers === 'object' ? raw.answers : null;
  if (!stored) return null;
  const answers = new Map();
  for (const question of detail.questions) {
    const value = stored[question.id];
    if (value === undefined || value === null) continue;
    if (question.type === 'single') {
      if (Number.isInteger(value) && value >= 0 && value < (question.options?.length ?? 0)) answers.set(question.id, value);
    } else if (question.type === 'multi') {
      const options = question.options ?? [];
      if (Array.isArray(value)) {
        const picked = [...new Set(value.filter(item => Number.isInteger(item) && item >= 0 && item < options.length))]
          .sort((a, b) => a - b);
        if (picked.length) answers.set(question.id, picked);
      }
    } else if (question.type === 'scale') {
      if (Number.isInteger(value) && value >= 1 && value <= 5) answers.set(question.id, value);
    } else if (typeof value === 'string' && value.trim() && value.length <= (question.maxLength ?? 200) + 40) {
      answers.set(question.id, value);
    }
  }
  return answers.size ? answers : null;
}

export function setupQuestionnaire({ request, onPending, onOpen, onClose, refresh, RequestError, uuidPattern }) {
  const body = document.getElementById('questionnaire-body');
  const actionStatus = document.getElementById('questionnaire-status');
  const alertBox = document.getElementById('questionnaire-alert');
  const alertText = document.getElementById('questionnaire-alert-text');
  const alertOpen = document.getElementById('questionnaire-alert-open');
  const alertClose = document.getElementById('questionnaire-alert-close');
  const openBadge = document.getElementById('questionnaire-open-badge');
  const openHint = document.getElementById('questionnaire-open-hint');
  const mineValue = document.getElementById('questionnaire-mine-value');
  const validId = value => typeof value === 'string' && uuidPattern.test(value);
  const validItem = item => !!item && typeof item === 'object' && validId(item.id) && typeof item.title === 'string' &&
    Number.isSafeInteger(item.questionCount) && item.questionCount >= 1 && Number.isSafeInteger(item.publishedAt);

  let enabled = false;
  let bound = false;
  let phase = null;
  let items = [];
  let submittedIds = new Set();
  let seeded = false;
  const alertedIds = new Set();
  let alertIds = [];
  let alertTimer = 0;
  let accessVersion = 0;

  let screen = 'list'; // 'list' | 'form' | 'done'
  let selectedId = null;
  let detail = null;
  let answers = new Map();
  let invalid = new Set();
  let attempted = false;
  let restoreNotice = false;
  let loading = false;
  let loadError = '';
  let submitting = false;
  let submitError = '';
  let formStartedAt = 0;
  let renderKey = '';
  let requestController = null;
  let actionController = null;

  // 表单内需要随输入实时更新的节点（避免整块重建导致输入焦点丢失）。
  let progressText = null;
  let progressBar = null;
  let progressFill = null;
  let progressHint = null;
  let footerText = null;
  let submitButton = null;
  let noteNode = null;
  const areas = [];
  const counters = [];

  const pendingCount = () => (enabled && bound ? items.filter(item => !submittedIds.has(item.id)).length : 0);

  function hideAlert() {
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = 0;
    alertIds = [];
    if (alertBox) alertBox.hidden = true;
  }

  function showAlert(fresh) {
    if (!alertBox || !alertText || !fresh.length) return;
    alertIds = fresh.map(item => item.id);
    const latest = fresh[0];
    alertText.textContent = fresh.length > 1
      ? `「${latest.title}」等共 ${fresh.length} 份新问卷已发布，请及时填写。`
      : `「${latest.title}」已发布，约 ${latest.questionCount} 题。`;
    alertBox.hidden = false;
    // 与作业提醒同时出现时向下错开，避免两条提醒叠在一起。
    const classwork = document.getElementById('classwork-alert');
    alertBox.classList.toggle('is-stacked', !!classwork && !classwork.hidden);
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = window.setTimeout(() => { alertBox.classList.remove('is-stacked'); hideAlert(); }, 15_000);
  }

  function paintBadges() {
    const pending = pendingCount();
    if (openBadge) {
      openBadge.textContent = String(pending);
      openBadge.hidden = pending === 0;
    }
    if (openHint) {
      openHint.textContent = !bound ? '请先选择你的身份' : pending ? `${pending} 份待填写` : '全部已提交';
    }
    if (mineValue) {
      mineValue.textContent = !bound ? '需先确认身份' : pending ? `${pending} 份待填写` : '已提交';
    }
    if (typeof onPending === 'function') onPending(pending);
  }

  function answerOf(question) {
    const value = answers.get(question.id);
    if (question.type === 'single' || question.type === 'scale') return typeof value === 'number' ? value : null;
    if (question.type === 'multi') return Array.isArray(value) && value.length ? value : null;
    return typeof value === 'string' && value.trim() ? value : null;
  }

  const isAnswered = question => answerOf(question) !== null;

  function answeredCount() {
    return detail ? detail.questions.filter(isAnswered).length : 0;
  }

  function missingRequired() {
    return detail ? detail.questions.filter(question => question.required !== false && !isAnswered(question)).length : 0;
  }

  function draftPayload() {
    if (!detail) return null;
    const stored = {};
    for (const question of detail.questions) {
      const value = answers.get(question.id);
      if (value === undefined) continue;
      if (question.type === 'text' && !String(value).trim()) continue;
      stored[question.id] = value;
    }
    return Object.keys(stored).length ? { answers: stored, at: Date.now() } : null;
  }

  function persistDraft() {
    if (!detail || detail.submitted) return;
    writeDraftRaw(detail.id, draftPayload());
  }

  function clearDraft(qid) {
    writeDraftRaw(qid, null);
  }

  function updateProgress() {
    if (!detail) return;
    const total = detail.questions.length;
    const done = answeredCount();
    const missing = attempted ? missingRequired() : 0;
    const writable = phase === 'running' && !detail.submitted && !submitting;
    if (progressText) progressText.textContent = `已完成 ${done} / ${total}`;
    if (progressBar) {
      progressBar.setAttribute('aria-valuemax', String(total));
      progressBar.setAttribute('aria-valuenow', String(done));
      progressBar.setAttribute('aria-valuetext', `已完成 ${done} / ${total} 题`);
    }
    if (progressFill) progressFill.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
    if (progressHint) {
      progressHint.textContent = missing ? `还有 ${missing} 题必答未完成` : '';
      progressHint.hidden = missing === 0;
    }
    if (footerText && !detail.submitted && phase !== 'ended') {
      footerText.textContent = !bound ? ''
        : phase === 'paused' ? '课间休息中，上课后再提交'
          : phase === 'draft' ? '上课后可提交'
            : missing ? `还有 ${missing} 题必答未完成` : `已完成 ${done} / ${total}`;
    }
    if (submitButton) {
      submitButton.disabled = !writable;
      submitButton.textContent = submitting ? '正在提交…' : submitError ? '重试提交' : '提交问卷';
    }
    if (noteNode) {
      noteNode.textContent = submitError || (restoreNotice ? '已恢复上次未提交的作答' : '');
      noteNode.hidden = !noteNode.textContent;
      noteNode.classList.toggle('is-error', !!submitError);
    }
  }

  function paintTextCount(area, counter, max) {
    const length = Array.from(area.value).length;
    counter.textContent = `${length} / ${max}`;
    // 接近上限才显示字数，避免长表单每处都挂着计数。
    counter.hidden = length < Math.max(1, max - 30);
  }

  function growArea(area) {
    area.style.height = 'auto';
    const line = Math.round(parseFloat(getComputedStyle(area).lineHeight) || 22);
    area.style.height = Math.min(Math.max(area.scrollHeight, line * 3 + 16), 280) + 'px';
  }

  function clearInvalid(block) {
    if (!block) return;
    block.removeAttribute('data-invalid');
    const error = block.querySelector('.pq-question-error');
    if (error) error.hidden = true;
  }

  function markInvalid(qid) {
    invalid.add(qid);
    const block = body?.querySelector(`.pq-question[data-qid="${qid}"]`);
    if (!block) return;
    block.dataset.invalid = 'true';
    const error = block.querySelector('.pq-question-error');
    if (error) error.hidden = false;
  }

  function clearAllInvalid() {
    invalid = new Set();
    for (const block of body?.querySelectorAll('.pq-question[data-invalid]') ?? []) clearInvalid(block);
  }

  function updateFromMulti(block, qid) {
    const picked = [...block.querySelectorAll('input[type="checkbox"]:checked')]
      .map(input => Number(input.value)).filter(Number.isInteger).sort((a, b) => a - b);
    if (picked.length) answers.set(qid, picked); else answers.delete(qid);
  }

  // ---- 渲染 ----

  function buildProgress() {
    const wrap = make('div', 'pq-progress');
    const row = make('div', 'pq-progress-row');
    progressText = make('span', 'pq-progress-text');
    row.append(progressText);
    progressBar = make('div', 'pq-progress-track');
    progressBar.setAttribute('role', 'progressbar');
    progressBar.setAttribute('aria-valuemin', '0');
    progressBar.setAttribute('aria-label', '作答进度');
    progressFill = make('span', 'pq-progress-fill');
    progressBar.append(progressFill);
    row.append(progressBar);
    wrap.append(row);
    progressHint = make('p', 'pq-progress-hint');
    progressHint.setAttribute('role', 'status');
    progressHint.hidden = true;
    wrap.append(progressHint);
    return wrap;
  }

  function buildEcho(block, question, value) {
    const echo = make('p', 'pq-echo');
    if (question.type === 'single') {
      const text = typeof value === 'number' && question.options?.[value] !== undefined ? question.options[value] : null;
      echo.append('你的选择：', make('b', null, text ?? '未作答'));
    } else if (question.type === 'multi') {
      const labels = Array.isArray(value)
        ? value.map(index => question.options?.[index]).filter(label => typeof label === 'string') : [];
      echo.append('你的选择：', make('b', null, labels.length ? labels.join('；') : '未作答'));
    } else if (question.type === 'scale') {
      echo.append('你的评分：', make('b', null, typeof value === 'number' ? `${value} 分` : '未作答'));
    } else {
      const text = typeof value === 'string' ? value.trim() : '';
      if (text) {
        echo.className = 'pq-echo pq-echo-text';
        echo.append(make('span', 'pq-echo-label', '你的回答：'), document.createTextNode(text));
      } else {
        echo.append('你的回答：', make('b', null, '未作答'));
      }
    }
    block.append(echo);
  }

  function buildQuestion(question, index, readOnly, submittedAnswers) {
    const block = make('section', 'pq-question');
    block.dataset.qid = question.id;
    if (readOnly) block.classList.add('is-readonly');
    const heading = make('h4', 'pq-question-title');
    heading.append(make('span', 'pq-question-no', String(index + 1)), make('span', 'pq-question-text', question.title));
    if (question.required === false) heading.append(make('em', 'pq-optional', '选答'));
    block.append(heading);

    if (readOnly) {
      const value = submittedAnswers ? submittedAnswers.get(question.id) : answers.get(question.id);
      buildEcho(block, question, value);
      return block;
    }

    if (question.type === 'single' || question.type === 'multi') {
      const group = make('div', 'pq-options');
      group.setAttribute('role', question.type === 'single' ? 'radiogroup' : 'group');
      group.setAttribute('aria-label', question.title);
      const current = answers.get(question.id);
      (question.options ?? []).forEach((label, optionIndex) => {
        const row = make('label', 'pq-option' + (question.type === 'multi' ? ' pq-option-multi' : ''));
        const input = document.createElement('input');
        input.type = question.type === 'single' ? 'radio' : 'checkbox';
        input.name = 'pq-' + question.id;
        input.value = String(optionIndex);
        input.className = 'pq-input';
        if (question.type === 'single') input.checked = current === optionIndex;
        else input.checked = Array.isArray(current) && current.includes(optionIndex);
        row.append(input, make('span', 'pq-option-text', label));
        group.append(row);
      });
      block.append(group);
    } else if (question.type === 'scale') {
      const scale = make('div', 'pq-scale');
      scale.setAttribute('role', 'radiogroup');
      scale.setAttribute('aria-label', question.title);
      const buttons = make('div', 'pq-scale-buttons');
      const current = answers.get(question.id);
      for (let value = 1; value <= 5; value += 1) {
        const item = make('label', 'pq-scale-item');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'pq-' + question.id;
        input.value = String(value);
        input.className = 'pq-scale-input';
        input.checked = current === value;
        item.append(input, make('span', 'pq-scale-num', String(value)));
        buttons.append(item);
      }
      scale.append(buttons);
      const ends = make('div', 'pq-scale-ends');
      ends.append(make('span', null, question.scaleMinLabel || ''), make('span', null, question.scaleMaxLabel || ''));
      scale.append(ends);
      block.append(scale);
    } else {
      const max = Number.isInteger(question.maxLength) && question.maxLength > 0 ? question.maxLength : 200;
      const area = document.createElement('textarea');
      area.className = 'pq-textarea';
      area.rows = 3;
      area.maxLength = max;
      area.placeholder = '写下你的想法';
      area.setAttribute('aria-label', question.title);
      const current = answers.get(question.id);
      area.value = typeof current === 'string' ? current : '';
      const foot = make('div', 'pq-text-foot');
      const counter = make('span', 'pq-count');
      counter.setAttribute('aria-hidden', 'true');
      foot.append(counter);
      area.addEventListener('input', () => {
        const value = area.value;
        if (value.trim()) answers.set(question.id, value); else answers.delete(question.id);
        growArea(area);
        paintTextCount(area, counter, max);
        clearInvalid(block);
        scheduleDraft();
        updateProgress();
      });
      block.append(area, foot);
      areas.push(area);
      counters.push({ area, counter, max });
    }

    const error = make('p', 'pq-question-error', '此题必答');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    block.append(error);
    return block;
  }

  function buildForm() {
    const readonlySubmitted = detail.submitted;
    const readOnly = readonlySubmitted || phase === 'ended';
    const wrap = make('div', 'pq-view pq-view-form' + (readOnly ? ' is-readonly' : ''));
    const submittedAnswers = readonlySubmitted
      ? new Map((detail.answers ?? []).map(answer => [answer.questionId, answer.value])) : null;

    if (!readOnly) wrap.append(buildProgress());
    // 中间内容（提示、标题、题目）放进独立滚动区，顶部进度与底部提交栏不覆盖内容。
    const scroll = make('div', 'pq-scroll');
    if (!readOnly) {
      noteNode = make('p', 'pq-notice');
      noteNode.setAttribute('role', 'status');
      noteNode.hidden = true;
      scroll.append(noteNode);
    } else if (readonlySubmitted) {
      const banner = make('p', 'pq-banner');
      banner.append(document.createTextNode('已提交'));
      if (Number.isFinite(detail.submittedAt)) {
        banner.append(document.createTextNode(' · ' + submittedTime.format(detail.submittedAt)));
      }
      scroll.append(banner);
    } else {
      scroll.append(make('p', 'pq-banner', '课程已结束，以下是你未提交的作答，无法再提交。'));
    }

    const head = make('header', 'pq-head');
    head.append(make('h3', 'pq-title', detail.title));
    head.append(make('p', 'pq-sub', `${detail.questions.length} 题 · 约 ${estimateMinutes(detail.questions.length)} 分钟`));
    if (detail.description) head.append(make('p', 'pq-desc', detail.description));
    scroll.append(head);

    if (!readOnly && items.length > 1) {
      const back = make('button', 'pq-back', '‹ 返回问卷列表');
      back.type = 'button';
      back.addEventListener('click', () => backToList());
      scroll.append(back);
    }

    const form = document.createElement('form');
    form.className = 'pq-questions';
    form.noValidate = true;
    form.addEventListener('submit', event => { event.preventDefault(); void submit(); });
    form.addEventListener('change', event => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const block = input.closest('.pq-question');
      const qid = block?.dataset.qid;
      const question = detail?.questions.find(item => item.id === qid);
      if (!question) return;
      if (question.type === 'single' || question.type === 'scale') answers.set(qid, Number(input.value));
      else if (question.type === 'multi') updateFromMulti(block, qid);
      else return;
      clearInvalid(block);
      scheduleDraft();
      updateProgress();
    });
    detail.questions.forEach((question, index) => {
      form.append(buildQuestion(question, index, readOnly, submittedAnswers));
    });

    scroll.append(form);
    wrap.append(scroll);
    if (!readOnly) {
      const footer = make('div', 'pq-footer');
      footerText = make('span', 'pq-footer-text');
      const hint = make('span', 'pq-footer-save', '作答会暂存在本机');
      const left = make('div', 'pq-footer-left');
      left.append(footerText, hint);
      submitButton = make('button', 'pq-submit', '提交问卷');
      submitButton.type = 'button';
      submitButton.addEventListener('click', () => void submit());
      footer.append(left, submitButton);
      wrap.append(footer);
    } else {
      const footer = make('div', 'pq-footer pq-footer-readonly');
      footerText = make('span', 'pq-footer-text', readonlySubmitted ? '已提交，不可修改' : '课程已结束，不可提交');
      const close = make('button', 'pq-submit pq-submit-ghost', '关闭');
      close.type = 'button';
      close.addEventListener('click', () => { if (typeof onClose === 'function') onClose(); });
      footer.append(footerText, close);
      wrap.append(footer);
    }

    return wrap;
  }

  function buildList() {
    const wrap = make('div', 'pq-view pq-view-list');
    if (items.length > 1) {
      wrap.append(make('p', 'pq-list-lead', `本场共 ${items.length} 份问卷 · ${pendingCount()} 份待填写`));
    }
    const list = make('ul', 'pq-list');
    for (const item of items) {
      const submitted = submittedIds.has(item.id);
      const li = make('li');
      const button = make('button', 'pq-list-item' + (submitted ? ' is-submitted' : '') + (selectedId === item.id ? ' is-current' : ''));
      button.type = 'button';
      button.dataset.qid = item.id;
      const main = make('span', 'pq-list-main');
      main.append(make('b', 'pq-list-title', item.title),
        make('span', 'pq-list-sub', `${item.questionCount} 题 · 约 ${estimateMinutes(item.questionCount)} 分钟`));
      const state = make('span', 'pq-list-state', submitted ? '已提交' : '待填写');
      button.append(main, state);
      button.addEventListener('click', () => { void openItem(item.id); });
      li.append(button);
      list.append(li);
    }
    wrap.append(list);
    return wrap;
  }

  function buildDone() {
    const wrap = make('div', 'pq-view pq-view-done');
    const check = make('div', 'pq-done-check');
    check.setAttribute('aria-hidden', 'true');
    check.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    wrap.append(check);
    wrap.append(make('h3', 'pq-done-title', '已提交'));
    wrap.append(make('p', 'pq-done-text', '你的作答已记录。'));
    const close = make('button', 'pq-submit pq-done-close', '关闭');
    close.type = 'button';
    close.addEventListener('click', () => { if (typeof onClose === 'function') onClose(); });
    wrap.append(close);
    return wrap;
  }

  function resetView(next = 'list') {
    screen = next;
    selectedId = null;
    detail = null;
    answers = new Map();
    invalid = new Set();
    attempted = false;
    restoreNotice = false;
    loading = false;
    loadError = '';
    submitting = false;
    submitError = '';
    requestController?.abort();
    requestController = null;
    actionController?.abort();
    actionController = null;
  }

  function resetNodes() {
    progressText = null;
    progressBar = null;
    progressFill = null;
    progressHint = null;
    footerText = null;
    submitButton = null;
    noteNode = null;
    areas.length = 0;
    counters.length = 0;
  }

  function render() {
    paintBadges();
    if (!body) return;
    resetNodes();
    let key;
    if (!enabled) key = 'disabled';
    else if (!bound) key = 'unbound';
    else if (screen === 'form') {
      key = ['form', selectedId, loading, loadError, detail ? `${detail.id}:${detail.submitted}` : '',
        phase, submitting, submitError, restoreNotice, items.length > 1].join('|');
    } else if (screen === 'done') key = 'done';
    else key = ['list', items.map(item => `${item.id}:${item.title}:${submittedIds.has(item.id) ? 1 : 0}`).join(',')].join('|');
    if (key === renderKey) return;
    renderKey = key;
    const panel = body.parentElement;
    if (panel) {
      panel.classList.toggle('pq-panel--form',
        enabled && bound && screen === 'form' && !loading && !loadError && !!detail);
    }

    if (!enabled) {
      body.replaceChildren();
      return;
    }
    if (!bound) {
      body.replaceChildren(make('p', 'empty-state pq-empty', '请先在「我的身份」中选择学生档案，再填写问卷。'));
      return;
    }
    if (screen === 'done') {
      body.replaceChildren(buildDone());
      return;
    }
    if (screen === 'list') {
      if (!items.length) body.replaceChildren(make('p', 'empty-state pq-empty', '本场暂无问卷。'));
      else body.replaceChildren(buildList());
      return;
    }
    // screen === 'form'
    if (loading) {
      body.replaceChildren(make('p', 'pq-loading', '正在读取问卷…'));
      return;
    }
    if (loadError || !detail) {
      const box = make('div', 'pq-load-error');
      const text = make('p', 'pq-load-error-text', loadError || '无法读取问卷，请重试。');
      text.setAttribute('role', 'alert');
      box.append(text);
      if (selectedId) {
        const retry = make('button', 'pq-submit pq-retry', '重试');
        retry.type = 'button';
        retry.addEventListener('click', () => { void openItem(selectedId); });
        box.append(retry);
      }
      body.replaceChildren(box);
      return;
    }
    const view = buildForm();
    body.replaceChildren(view);
    for (const area of areas) growArea(area);
    for (const item of counters) paintTextCount(item.area, item.counter, item.max);
    updateProgress();
  }

  // ---- 读取与提交 ----

  function backToList() {
    requestController?.abort();
    requestController = null;
    resetView('list');
    render();
  }

  async function openItem(qid) {
    if (!enabled || !bound || !validId(qid)) return;
    requestController?.abort();
    actionController?.abort();
    actionController = null;
    const controller = new AbortController();
    requestController = controller;
    screen = 'form';
    selectedId = qid;
    detail = null;
    answers = new Map();
    invalid = new Set();
    attempted = false;
    restoreNotice = false;
    loading = true;
    loadError = '';
    submitting = false;
    submitError = '';
    render();
    try {
      const next = await request('questionnaires/' + qid, undefined, { controller, timeoutMs: 10_000 });
      if (requestController !== controller) return;
      if (!validDetail(next)) throw new Error('问卷数据无效');
      detail = next;
      loading = false;
      formStartedAt = Date.now();
      if (!detail.submitted && phase !== 'ended') {
        const saved = readDraft(qid, detail);
        if (saved) {
          answers = saved;
          restoreNotice = true;
        }
      }
      render();
    } catch (error) {
      if (requestController !== controller) return;
      loading = false;
      if (error instanceof RequestError && error.status === 404) {
        selectedId = null;
        screen = 'list';
        status(actionStatus, '该问卷已撤回。');
        resetView('list');
        render();
        void refresh();
      } else if (error instanceof RequestError && error.code === 'CLASSWORK_UNBOUND') {
        loadError = '请先在「我的身份」中选择学生档案。';
        render();
        void refresh();
      } else {
        loadError = error instanceof RequestError && error.status < 500 ? error.message : '无法读取问卷，请重试。';
        render();
      }
    }
  }

  function setSubmitFailure(message) {
    submitting = false;
    submitError = message;
    render();
    status(actionStatus, '');
  }

  async function submit() {
    if (submitting || !detail || detail.submitted || loading) return;
    if (phase === 'paused') {
      setSubmitFailure('课间休息中，上课后再提交；作答已保留。');
      return;
    }
    if (phase === 'ended') {
      setSubmitFailure('课程已结束，无法提交。');
      return;
    }
    if (phase !== 'running') {
      setSubmitFailure('等待上课后再提交；作答已保留。');
      return;
    }
    attempted = true;
    const missing = detail.questions.filter(question => question.required !== false && !isAnswered(question));
    if (missing.length) {
      clearAllInvalid();
      for (const question of missing) markInvalid(question.id);
      updateProgress();
      const first = body.querySelector('.pq-question[data-invalid="true"]');
      if (first) {
        first.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        first.querySelector('input, textarea')?.focus({ preventScroll: true });
      }
      return;
    }
    const payload = [];
    for (const question of detail.questions) {
      if (!isAnswered(question)) continue;
      const value = answers.get(question.id);
      if (question.type === 'multi') payload.push({ questionId: question.id, value: [...value].sort((a, b) => a - b) });
      else if (question.type === 'text') payload.push({ questionId: question.id, value: value.trim() });
      else payload.push({ questionId: question.id, value });
    }
    const durationMs = Math.max(0, Math.min(3_600_000, Date.now() - formStartedAt));
    const controller = new AbortController();
    actionController = controller;
    submitting = true;
    submitError = '';
    status(actionStatus, '');
    render();
    try {
      const result = await request('questionnaires/' + detail.id + '/responses', { answers: payload, durationMs },
        { controller, timeoutMs: 12_000 });
      if (actionController !== controller) return;
      if (!result || typeof result.id !== 'string') throw new Error('提交回执无效');
      const id = detail.id;
      submittedIds.add(id);
      clearDraft(id);
      actionController = null;
      submitting = false;
      showDone();
    } catch (error) {
      if (actionController !== controller) return;
      actionController = null;
      submitting = false;
      const message = error instanceof RequestError ? error.message : '';
      if (error instanceof RequestError) {
        if (error.code === 'QUESTIONNAIRE_ALREADY_SUBMITTED') {
          submittedIds.add(detail.id);
          clearDraft(detail.id);
          void openItem(detail.id);
          return;
        }
        if (error.code === 'INTERACTION_PAUSED') {
          phase = 'paused';
          setSubmitFailure('课间休息中，上课后再提交；作答已保留。');
          return;
        }
        if (error.status === 404) {
          clearDraft(detail.id);
          resetView('list');
          status(actionStatus, '该问卷已撤回。');
          render();
          void refresh();
          return;
        }
        if (error.code === 'CLASSWORK_UNBOUND') {
          setSubmitFailure('请先在「我的身份」中选择学生档案。');
          void refresh();
          return;
        }
        if (error.status === 410) {
          phase = 'ended';
          setSubmitFailure(message || '课程已结束，无法提交。');
          return;
        }
        if (error.status === 400) {
          persistDraft();
          setSubmitFailure(message || '作答内容无效，请检查后重试。');
          return;
        }
      }
      persistDraft();
      setSubmitFailure('未收到提交结果，作答已保留，请重试。');
    }
  }

  function showDone() {
    resetView('done');
    loadError = '';
    status(actionStatus, '');
    render();
  }

  let draftTimer = 0;
  function scheduleDraft() {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = window.setTimeout(() => {
      draftTimer = 0;
      persistDraft();
    }, 200);
  }

  function apply(snapshot, nextPhase) {
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.bound !== 'boolean' || !Array.isArray(snapshot.items)) {
      return revoke();
    }
    if (snapshot.items.some(item => !validItem(item))) return revoke();
    const nextSubmitted = new Set((Array.isArray(snapshot.submittedIds) ? snapshot.submittedIds : []).filter(validId));
    const beforeIds = new Set(items.map(item => item.id));
    const fresh = snapshot.bound ? snapshot.items.filter(item => !beforeIds.has(item.id)) : [];
    enabled = true;
    phase = nextPhase;
    bound = snapshot.bound;
    items = snapshot.items;
    submittedIds = snapshot.bound ? nextSubmitted : new Set();

    if (screen === 'form' && selectedId && !items.some(item => item.id === selectedId)) {
      // 正在作答的问卷被撤回：退出表单（多份时回列表；单份时由上层隐藏入口并关闭抽屉）。
      resetView('list');
      status(actionStatus, '该问卷已撤回。');
    }
    if (screen === 'done' && !items.length) resetView('list');

    if (!seeded) {
      // 未绑定身份时不记「已见」：首次绑定后已有的问卷按旧问卷处理，不弹提醒（与随堂作业一致）。
      if (bound) {
        for (const item of items) alertedIds.add(item.id);
        seeded = true;
      }
    } else {
      const unseen = fresh.filter(item => !alertedIds.has(item.id));
      for (const item of items) alertedIds.add(item.id);
      const pendingUnseen = unseen.filter(item => !submittedIds.has(item.id));
      if (bound && nextPhase === 'running' && pendingUnseen.length) showAlert(pendingUnseen);
    }
    // 提醒条上的问卷若已全部提交或被撤回，提醒随即收起。
    if (alertIds.length && alertBox && !alertBox.hidden &&
        alertIds.every(id => !items.some(item => item.id === id && !submittedIds.has(item.id)))) hideAlert();
    render();
  }

  function revoke(restoreFocus = true) {
    accessVersion += 1;
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = 0;
    const had = enabled;
    enabled = false;
    bound = false;
    phase = null;
    items = [];
    submittedIds = new Set();
    seeded = false;
    alertedIds.clear();
    hideAlert();
    if (alertBox) alertBox.classList.remove('is-stacked');
    requestController?.abort();
    requestController = null;
    actionController?.abort();
    actionController = null;
    resetView('list');
    renderKey = '';
    render();
    if (had && restoreFocus && body?.contains(document.activeElement)) {
      document.getElementById('connection-status')?.focus({ preventScroll: true });
    }
  }

  alertOpen?.addEventListener('click', () => {
    hideAlert();
    if (typeof onOpen === 'function') onOpen();
  });
  alertClose?.addEventListener('click', () => {
    alertBox?.classList.remove('is-stacked');
    hideAlert();
  });

  /** 抽屉打开时调用：多份先看列表，只有 1 份直接进入作答/回显；每次重新打开回到列表或单份入口。 */
  function open() {
    if (!enabled) return;
    status(actionStatus, '');
    resetView('list');
    renderKey = '';
    if (bound && items.length === 1) {
      void openItem(items[0].id);
      return;
    }
    render();
  }

  return {
    apply, revoke, open,
    pause() {
      if (!enabled) return;
      phase = 'paused';
      render();
    },
    pendingCount,
    get version() { return accessVersion; },
    get screen() { return screen; },
  };
}
