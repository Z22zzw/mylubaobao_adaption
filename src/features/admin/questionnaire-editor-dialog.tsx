import { useEffect, useRef, useState } from 'react';
import { Button, Field, Select } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import {
  questionnaireLimits, questionnaireQuestionTypes, questionnaireTypeLabels,
  validateQuestionnaireDraft,
  type QuestionnaireAiMeta, type QuestionnaireDraft, type QuestionnaireQuestionType, type QuestionnaireSummary,
  type QuestionnaireValidationIssue,
} from '../../contracts/questionnaires.ts';
import { questionnaireApi } from './questionnaire-api.ts';

interface EditorQuestion {
  key: string;
  type: QuestionnaireQuestionType;
  title: string;
  required: boolean;
  options: string[];
  scaleMinLabel: string;
  scaleMaxLabel: string;
  maxLength: number;
}

interface EditorState {
  title: string;
  description: string;
  questions: EditorQuestion[];
}

let questionKeySeq = 0;
const nextKey = () => `q-${Date.now()}-${questionKeySeq++}`;

function emptyQuestion(type: QuestionnaireQuestionType = 'single'): EditorQuestion {
  return {
    key: nextKey(), type, title: '', required: true,
    options: type === 'single' || type === 'multi' ? ['', ''] : ['', ''],
    scaleMinLabel: '', scaleMaxLabel: '',
    maxLength: questionnaireLimits.textLengthDefault,
  };
}

function fromDraft(draft: QuestionnaireDraft | null): EditorState {
  if (!draft || !draft.questions?.length) {
    return { title: draft?.title ?? '', description: draft?.description ?? '', questions: [emptyQuestion('single')] };
  }
  return {
    title: draft.title,
    description: draft.description ?? '',
    questions: draft.questions.map(question => ({
      key: nextKey(),
      type: question.type,
      title: question.title,
      required: question.required,
      options: question.options ? [...question.options] : ['', ''],
      scaleMinLabel: question.scaleMinLabel ?? '',
      scaleMaxLabel: question.scaleMaxLabel ?? '',
      maxLength: question.maxLength ?? questionnaireLimits.textLengthDefault,
    })),
  };
}

export function QuestionnaireEditorDialog({
  open, mode, initial, aiMeta, meetingId, blocked, onClose, onPublished,
}: {
  open: boolean;
  mode: 'ai' | 'manual';
  initial: QuestionnaireDraft | null;
  aiMeta: QuestionnaireAiMeta | null;
  meetingId: string;
  blocked: boolean;
  onClose: () => void;
  onPublished: (list: QuestionnaireSummary[]) => void;
}) {
  const [state, setState] = useState<EditorState>(() => fromDraft(initial));
  const [errors, setErrors] = useState<QuestionnaireValidationIssue[]>([]);
  const [submitError, setSubmitError] = useState('');
  const [publishing, setPublishing] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setState(fromDraft(initial));
    setErrors([]);
    setSubmitError('');
    setPublishing(false);
  }, [open, initial]);

  useEffect(() => {
    if (!open) return;
    return () => { controllerRef.current?.abort(); controllerRef.current = null; };
  }, [open]);

  function patchQuestion(index: number, patch: Partial<EditorQuestion>) {
    setState(current => ({
      ...current,
      questions: current.questions.map((question, position) => position === index ? { ...question, ...patch } : question),
    }));
    setErrors([]);
    setSubmitError('');
  }

  function changeType(index: number, type: QuestionnaireQuestionType) {
    const question = state.questions[index]!;
    patchQuestion(index, {
      type,
      options: type === 'single' || type === 'multi'
        ? (question.options.length >= 2 ? question.options : ['', ''])
        : question.options,
      maxLength: type === 'text' && (!question.maxLength || question.maxLength < questionnaireLimits.textLengthMin)
        ? questionnaireLimits.textLengthDefault : question.maxLength,
    });
  }

  function addQuestion() {
    if (state.questions.length >= questionnaireLimits.questionsMax) return;
    setState(current => ({ ...current, questions: [...current.questions, emptyQuestion('single')] }));
    setErrors([]);
  }

  function removeQuestion(index: number) {
    if (state.questions.length <= questionnaireLimits.questionsMin) return;
    setState(current => ({ ...current, questions: current.questions.filter((_, position) => position !== index) }));
    setErrors([]);
  }

  function moveQuestion(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= state.questions.length) return;
    setState(current => {
      const next = [...current.questions];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return { ...current, questions: next };
    });
    setErrors([]);
  }

  function patchOption(questionIndex: number, optionIndex: number, value: string) {
    const question = state.questions[questionIndex]!;
    const options = question.options.map((option, position) => position === optionIndex ? value : option);
    patchQuestion(questionIndex, { options });
  }

  function addOption(questionIndex: number) {
    const question = state.questions[questionIndex]!;
    if (question.options.length >= questionnaireLimits.optionsMax) return;
    patchQuestion(questionIndex, { options: [...question.options, ''] });
  }

  function removeOption(questionIndex: number, optionIndex: number) {
    const question = state.questions[questionIndex]!;
    if (question.options.length <= questionnaireLimits.optionsMin) return;
    patchQuestion(questionIndex, { options: question.options.filter((_, position) => position !== optionIndex) });
  }

  function buildPayload() {
    return {
      title: state.title,
      description: state.description,
      questions: state.questions.map(question => {
        const base = { type: question.type, title: question.title, required: question.required };
        if (question.type === 'single' || question.type === 'multi') {
          return { ...base, options: question.options };
        }
        if (question.type === 'scale') {
          return {
            ...base, scaleMin: questionnaireLimits.scaleMin, scaleMax: questionnaireLimits.scaleMax,
            scaleMinLabel: question.scaleMinLabel, scaleMaxLabel: question.scaleMaxLabel,
          };
        }
        return { ...base, maxLength: question.maxLength };
      }),
    };
  }

  async function publish() {
    if (publishing || blocked) return;
    const validated = validateQuestionnaireDraft(buildPayload());
    if (!validated.ok) {
      setErrors(validated.errors);
      setSubmitError('');
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('.q-editor [aria-invalid="true"]')?.focus();
      });
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    setPublishing(true);
    setErrors([]);
    setSubmitError('');
    try {
      const payload = {
        ...validated.value,
        source: mode === 'ai' ? 'ai' as const : 'manual' as const,
        ...(mode === 'ai' && aiMeta ? { ai: aiMeta } : {}),
      };
      const result = await questionnaireApi.publish(meetingId, payload, controller.signal);
      if (controller.signal.aborted) return;
      onPublished(result.questionnaires);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setSubmitError(questionnaireApi.errorMessage(cause, '未收到发布结果，编辑内容已保留。'));
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setPublishing(false);
      }
    }
  }

  const errorFor = (path: string) => errors.find(error => error.path === path);
  const questionInvalid = (index: number) => errors.some(error =>
    error.path === `questions.${index}` || error.path.startsWith(`questions.${index}.`));
  const messageList = [...new Set(errors.map(error => error.message))].slice(0, 3);

  return (
    <Dialog label="编辑问卷" open={open} onDismiss={onClose} busy={publishing} className="q-dialog q-dialog-editor">
      <form className="q-form q-editor" noValidate onSubmit={event => { event.preventDefault(); void publish(); }}>
        {mode === 'ai' && <p className="q-draft-hint small">AI 草稿 · 可直接修改后发布</p>}
        <label className="q-field">
          <span className="q-field-label">问卷标题</span>
          <Field value={state.title} maxLength={questionnaireLimits.titleLength} readOnly={publishing}
            aria-invalid={errorFor('title') ? true : undefined}
            placeholder="例如：二次函数的图像与性质"
            onChange={event => { setState(current => ({ ...current, title: event.currentTarget.value })); setErrors([]); setSubmitError(''); }} />
          <span className="q-count">{state.title.length}/{questionnaireLimits.titleLength}</span>
        </label>
        <label className="q-field">
          <span className="q-field-label">说明 <em className="muted">· 选填</em></span>
          <textarea className="field" rows={2} value={state.description} maxLength={questionnaireLimits.descriptionLength}
            readOnly={publishing} aria-invalid={errorFor('description') ? true : undefined}
            placeholder="可以补充面向对象或填写提示"
            onChange={event => { setState(current => ({ ...current, description: event.currentTarget.value })); setErrors([]); setSubmitError(''); }} />
          <span className="q-count">{state.description.length}/{questionnaireLimits.descriptionLength}</span>
        </label>

        <div className="q-editor-questions">
          {state.questions.map((question, index) => {
            const invalid = questionInvalid(index);
            const titleError = errorFor(`questions.${index}.title`);
            const optionsError = errorFor(`questions.${index}.options`);
            const scaleError = errorFor(`questions.${index}.scale`);
            const labelError = errorFor(`questions.${index}.scaleMinLabel`) ?? errorFor(`questions.${index}.scaleMaxLabel`);
            const lengthError = errorFor(`questions.${index}.maxLength`);
            const hasOptions = question.type === 'single' || question.type === 'multi';
            return (
              <section key={question.key} className={`q-editor-question${invalid ? ' is-invalid' : ''}`} data-question={index}
                aria-label={`第 ${index + 1} 题`}>
                <header className="q-editor-question-head">
                  <span className="q-question-no">{index + 1}</span>
                  <Select aria-label={`第 ${index + 1} 题题型`} value={question.type} disabled={publishing}
                    onChange={event => changeType(index, event.currentTarget.value as QuestionnaireQuestionType)}>
                    {questionnaireQuestionTypes.map(type => (
                      <option key={type} value={type}>{questionnaireTypeLabels[type]}</option>
                    ))}
                  </Select>
                  <label className="q-required-toggle">
                    <input type="checkbox" checked={question.required} disabled={publishing}
                      onChange={event => patchQuestion(index, { required: event.currentTarget.checked })} />
                    必答
                  </label>
                  <span className="q-editor-question-tools">
                    <button type="button" className="q-icon-btn" aria-label={`上移第 ${index + 1} 题`}
                      disabled={publishing || index === 0} onClick={() => moveQuestion(index, -1)}>↑</button>
                    <button type="button" className="q-icon-btn" aria-label={`下移第 ${index + 1} 题`}
                      disabled={publishing || index === state.questions.length - 1} onClick={() => moveQuestion(index, 1)}>↓</button>
                    <button type="button" className="q-icon-btn" aria-label={`删除第 ${index + 1} 题`}
                      disabled={publishing || state.questions.length <= questionnaireLimits.questionsMin}
                      onClick={() => removeQuestion(index)}>删除</button>
                  </span>
                </header>
                <label className="q-field q-field-inline">
                  <span className="q-field-label">题干</span>
                  <Field value={question.title} maxLength={questionnaireLimits.questionTitleLength} readOnly={publishing}
                    aria-invalid={titleError ? true : undefined} placeholder="请输入题目内容"
                    onChange={event => patchQuestion(index, { title: event.currentTarget.value })} />
                </label>
                {titleError && <p className="q-field-error" role="alert">{titleError.message}</p>}

                {hasOptions && (
                  <div className="q-options">
                    {question.options.map((option, optionIndex) => (
                      <div key={optionIndex} className="q-option-row">
                        <span className="q-option-mark" aria-hidden="true">{question.type === 'multi' ? '☐' : '○'}</span>
                        <Field value={option} maxLength={questionnaireLimits.optionLength} readOnly={publishing}
                          aria-label={`第 ${index + 1} 题选项 ${optionIndex + 1}`}
                          aria-invalid={optionsError ? true : undefined}
                          placeholder={`选项 ${optionIndex + 1}`}
                          onChange={event => patchOption(index, optionIndex, event.currentTarget.value)} />
                        <button type="button" className="q-icon-btn" aria-label={`删除第 ${index + 1} 题选项 ${optionIndex + 1}`}
                          disabled={publishing || question.options.length <= questionnaireLimits.optionsMin}
                          onClick={() => removeOption(index, optionIndex)}>删除</button>
                      </div>
                    ))}
                    {optionsError && <p className="q-field-error" role="alert">{optionsError.message}</p>}
                    {question.options.length < questionnaireLimits.optionsMax && (
                      <button type="button" className="q-link" disabled={publishing} onClick={() => addOption(index)}>＋ 添加选项</button>
                    )}
                  </div>
                )}

                {question.type === 'scale' && (
                  <div className="q-scale-row">
                    <span className="small muted">1–5 分</span>
                    <Field value={question.scaleMinLabel} maxLength={questionnaireLimits.scaleLabelLength} readOnly={publishing}
                      aria-label={`第 ${index + 1} 题左端标签`} aria-invalid={labelError ? true : undefined}
                      placeholder="很不符合"
                      onChange={event => patchQuestion(index, { scaleMinLabel: event.currentTarget.value })} />
                    <Field value={question.scaleMaxLabel} maxLength={questionnaireLimits.scaleLabelLength} readOnly={publishing}
                      aria-label={`第 ${index + 1} 题右端标签`} aria-invalid={labelError ? true : undefined}
                      placeholder="很符合"
                      onChange={event => patchQuestion(index, { scaleMaxLabel: event.currentTarget.value })} />
                  </div>
                )}
                {question.type === 'scale' && (scaleError || labelError) && (
                  <p className="q-field-error" role="alert">{(scaleError ?? labelError)!.message}</p>
                )}

                {question.type === 'text' && (
                  <div className="q-scale-row">
                    <span className="small muted">最多字数</span>
                    <Field type="number" min={questionnaireLimits.textLengthMin} max={questionnaireLimits.textLengthMax}
                      value={question.maxLength} readOnly={publishing} aria-label={`第 ${index + 1} 题最多字数`}
                      aria-invalid={lengthError ? true : undefined}
                      onChange={event => patchQuestion(index, { maxLength: Number(event.currentTarget.value) })} />
                  </div>
                )}
                {question.type === 'text' && lengthError && <p className="q-field-error" role="alert">{lengthError.message}</p>}
              </section>
            );
          })}
        </div>

        <div className="q-editor-add">
          <button type="button" className="q-link" disabled={publishing || state.questions.length >= questionnaireLimits.questionsMax}
            onClick={addQuestion}>＋ 添加题目</button>
          <span className="small muted">{state.questions.length} / {questionnaireLimits.questionsMax} 题</span>
        </div>

        {(messageList.length > 0 || submitError) && (
          <div className="q-form-error" role="alert">
            {submitError ? <p>{submitError}</p> : messageList.map(message => <p key={message}>{message}</p>)}
          </div>
        )}
        {mode === 'ai' && aiMeta && (
          <p className="small muted q-ai-meta">由 {aiMeta.model} 生成 · 发布后不可再编辑</p>
        )}
        <div className="q-form-actions">
          <Button type="button" disabled={publishing} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={publishing || blocked}>
            {publishing ? '正在发布…' : '发布问卷'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
