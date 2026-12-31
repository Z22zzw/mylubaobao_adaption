import { useEffect, useRef, useState } from 'react';
import { Button, Field } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import {
  questionnaireLimits, questionnaireQuestionTypes, questionnaireTypeLabels,
  type QuestionnaireAiMeta, type QuestionnaireDraft, type QuestionnaireQuestionType,
} from '../../contracts/questionnaires.ts';
import { questionnaireApi } from './questionnaire-api.ts';

export function QuestionnaireAiDialog({ open, meetingId, blocked, onClose, onDraft }: {
  open: boolean;
  meetingId: string;
  blocked: boolean;
  onClose: () => void;
  onDraft: (draft: QuestionnaireDraft, meta: QuestionnaireAiMeta) => void;
}) {
  const [topic, setTopic] = useState('');
  const [note, setNote] = useState('');
  const [count, setCount] = useState<number>(questionnaireLimits.aiQuestionsDefault);
  const [types, setTypes] = useState<QuestionnaireQuestionType[]>([...questionnaireQuestionTypes]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [attempted, setAttempted] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    setTopic('');
    setNote('');
    setCount(questionnaireLimits.aiQuestionsDefault);
    setTypes([...questionnaireQuestionTypes]);
    setError('');
    setPending(false);
    setElapsed(0);
    setAttempted(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return () => { controllerRef.current?.abort(); controllerRef.current = null; };
  }, [open]);

  useEffect(() => {
    if (!pending) return;
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(value => value + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [pending]);

  function toggleType(type: QuestionnaireQuestionType) {
    if (pending) return;
    setError('');
    setTypes(current => {
      if (current.includes(type)) {
        if (current.length <= 1) {
          setError('至少保留一种题型。');
          return current;
        }
        return current.filter(item => item !== type);
      }
      return [...questionnaireQuestionTypes.filter(item => item === type || current.includes(item))];
    });
  }

  async function generate() {
    if (pending || blocked) return;
    const trimmed = topic.trim();
    setAttempted(true);
    if (!trimmed) {
      setError('请填写问卷主题。');
      (document.getElementById('q-ai-topic') as HTMLInputElement | null)?.focus();
      return;
    }
    if ([...trimmed].length > questionnaireLimits.titleLength) {
      setError(`问卷主题不超过 ${questionnaireLimits.titleLength} 字。`);
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    setPending(true);
    setError('');
    try {
      const result = await questionnaireApi.draft(meetingId, { topic: trimmed, note: note.trim(), count, types }, controller.signal);
      if (controller.signal.aborted) return;
      onDraft(result.draft, { model: result.meta.model, promptVersion: result.meta.promptVersion, topic: trimmed });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(questionnaireApi.errorMessage(cause, '生成失败，请检查网络后重试。'));
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setPending(false);
      }
    }
  }

  function cancelPending() {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setPending(false);
  }

  const countLabel = `${count} 题`;

  return (
    <Dialog label="AI 代写问卷" open={open} onDismiss={onClose} busy={pending} className="q-dialog q-dialog-ai">
      <form className="q-form" onSubmit={event => { event.preventDefault(); void generate(); }}>
        <p className="small muted q-form-lead">使用千问 Token Plan 生成草稿，发布前可修改。</p>
        <label className="q-field">
          <span className="q-field-label">问卷主题</span>
          <Field id="q-ai-topic" data-dialog-initial-focus maxLength={questionnaireLimits.titleLength} value={topic}
            readOnly={pending} placeholder="例如：二次函数的图像与性质"
            aria-invalid={attempted && !topic.trim() ? true : undefined}
            onChange={event => { setTopic(event.currentTarget.value); setError(''); }} />
          <span className="q-count">{topic.length}/{questionnaireLimits.titleLength}</span>
        </label>
        <label className="q-field">
          <span className="q-field-label">补充说明 <em className="muted">· 选填</em></span>
          <Field maxLength={questionnaireLimits.noteLength} value={note} readOnly={pending}
            placeholder="年级、进度、想重点了解什么（可不填）"
            onChange={event => setNote(event.currentTarget.value)} />
          <span className="q-count">{note.length}/{questionnaireLimits.noteLength}</span>
        </label>
        <div className="q-field">
          <span className="q-field-label">题目数量</span>
          <div className="q-stepper" role="group" aria-label="题目数量">
            <Button type="button" disabled={pending || count <= questionnaireLimits.aiQuestionsMin} aria-label="减少一题"
              onClick={() => setCount(value => Math.max(questionnaireLimits.aiQuestionsMin, value - 1))}>−</Button>
            <output aria-live="polite">{countLabel}</output>
            <Button type="button" disabled={pending || count >= questionnaireLimits.aiQuestionsMax} aria-label="增加一题"
              onClick={() => setCount(value => Math.min(questionnaireLimits.aiQuestionsMax, value + 1))}>+</Button>
          </div>
        </div>
        <div className="q-field">
          <span className="q-field-label">题型</span>
          <div className="q-chips" role="group" aria-label="题型">
            {questionnaireQuestionTypes.map(type => (
              <button key={type} type="button" className="q-chip" aria-pressed={types.includes(type)}
                disabled={pending} onClick={() => toggleType(type)}>
                {questionnaireTypeLabels[type]}
              </button>
            ))}
          </div>
        </div>
        {error && <p className="q-form-error" role="alert">{error}</p>}
        {pending && (
          <p className="q-ai-progress small muted" role="status">
            <span className="q-spinner" aria-hidden="true" />
            正在出题，通常 5–15 秒 · 已用时 {elapsed} 秒
            <button type="button" className="q-link" onClick={cancelPending}>取消</button>
          </p>
        )}
        <div className="q-form-actions">
          {pending ? (
            <Button type="button" onClick={cancelPending}>取消</Button>
          ) : (
            <Button type="button" onClick={onClose}>取消</Button>
          )}
          <Button type="submit" variant="primary" disabled={pending || blocked}>
            {pending ? '正在生成…' : error ? '重试' : '生成问卷'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
