import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';
import type {
  QuestionnaireAiMeta, QuestionnaireDraft, QuestionnaireSummary,
} from '../../contracts/questionnaires.ts';
import { questionnaireApi } from './questionnaire-api.ts';
import { QuestionnaireAiDialog } from './questionnaire-ai-dialog.tsx';
import { QuestionnaireEditorDialog } from './questionnaire-editor-dialog.tsx';
import { QuestionnaireResultsDialog } from './questionnaire-results-dialog.tsx';

type EditorState =
  | { open: false }
  | { open: true; mode: 'manual' | 'ai'; initial: QuestionnaireDraft | null; aiMeta: QuestionnaireAiMeta | null };

const listSignature = (list: QuestionnaireSummary[]) =>
  list.map(item => `${item.id}:${item.status}:${item.responseCount}:${item.title}`).join('\u0000');

/** 控台「作业 → 问卷调查」：发布（AI 代写 / 手动）、撤回、查看结果。无开关，发布即出现在手机端，撤回即消失。 */
export function AdminQuestionnairePanel({ meetingId, blocked }: { meetingId: string; blocked: boolean }) {
  const [list, setList] = useState<QuestionnaireSummary[] | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [aiOpen, setAiOpen] = useState(false);
  const [editor, setEditor] = useState<EditorState>({ open: false });
  const [resultsId, setResultsId] = useState<string | null>(null);
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const signature = useRef('');

  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function refresh() {
      try {
        const next = await questionnaireApi.list(meetingId, new AbortController().signal);
        if (!alive) return;
        const key = listSignature(next.questionnaires);
        if (key !== signature.current) {
          signature.current = key;
          setList(next.questionnaires);
        }
        setError('');
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') {
          setError(questionnaireApi.errorMessage(cause, '无法读取问卷列表。'));
        }
      } finally {
        if (alive) timer = window.setTimeout(() => void refresh(), 2_000);
      }
    }
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, reload]);

  function applyList(next: QuestionnaireSummary[]) {
    signature.current = listSignature(next);
    setList(next);
    setError('');
  }

  async function withdraw(id: string) {
    if (blocked || withdrawingId) return;
    setWithdrawingId(id);
    setError('');
    try {
      const result = await questionnaireApi.withdraw(meetingId, id, new AbortController().signal);
      applyList(result.questionnaires);
      setNotice('问卷已撤回，已回收数据仍可查看。');
    } catch (cause) {
      setError(questionnaireApi.errorMessage(cause, '撤回失败，请重试。'));
    } finally {
      setWithdrawingId(null);
    }
  }

  const publishedCount = list?.filter(item => item.status === 'published').length ?? 0;

  return (
    <section className="q-panel" aria-label="问卷调查">
      <header className="q-panel-head">
        <div className="q-panel-title">
          <h3 className="admin-subhead">问卷调查</h3>
          <p className="meeting-hint q-panel-sub">
            {list ? `已发布 ${publishedCount} 份 · 撤回后仍保留数据` : '正在读取问卷…'}
          </p>
        </div>
        <div className="q-panel-actions">
          <Button variant="primary" icon="spark" disabled={blocked} onClick={() => { setNotice(''); setAiOpen(true); }}>
            AI 代写问卷
          </Button>
          <button type="button" className="q-link" disabled={blocked}
            onClick={() => { setNotice(''); setEditor({ open: true, mode: 'manual', initial: null, aiMeta: null }); }}>
            手动新建
          </button>
        </div>
      </header>

      {error && (
        <div className="course-panel-actions">
          <p className="meeting-hint" role="alert">{error}</p>
          <Button onClick={() => setReload(current => current + 1)}>重试读取</Button>
        </div>
      )}

      {list === null && !error && <p className="meeting-hint" role="status">正在读取问卷…</p>}

      {list && (list.length === 0 ? (
        <p className="meeting-hint">还没有发布问卷。用 AI 代写题目，或手动新建一份。</p>
      ) : (
        <ol className="q-list" aria-label="问卷列表">
          {list.map(item => (
            <li key={item.id} className="q-list-item" data-status={item.status}>
              <div className="q-list-main">
                <strong className="q-list-title">{item.title}</strong>
                <p className="q-list-meta">
                  {item.status === 'published'
                    ? `已发布 · 已回收 ${item.responseCount} 份`
                    : `已撤回 · 保留 ${item.responseCount} 份数据`}
                  <span> · {item.questionCount} 题</span>
                </p>
              </div>
              <div className="q-list-actions">
                <button type="button" className="q-link" onClick={() => setResultsId(item.id)}>查看数据</button>
                {item.status === 'published' && (
                  <button type="button" className="q-link q-link-danger" disabled={blocked || withdrawingId !== null}
                    onClick={() => void withdraw(item.id)}>
                    {withdrawingId === item.id ? '正在撤回…' : '撤回'}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      ))}

      <p className="meeting-hint q-panel-notice" role="status" aria-live="polite">{notice}</p>

      <QuestionnaireAiDialog open={aiOpen} meetingId={meetingId} blocked={blocked}
        onClose={() => setAiOpen(false)}
        onDraft={(draft, meta) => {
          setAiOpen(false);
          setNotice('');
          setEditor({ open: true, mode: 'ai', initial: draft, aiMeta: meta });
        }} />

      <QuestionnaireEditorDialog open={editor.open} mode={editor.open ? editor.mode : 'manual'}
        initial={editor.open ? editor.initial : null} aiMeta={editor.open ? editor.aiMeta : null}
        meetingId={meetingId} blocked={blocked}
        onClose={() => setEditor({ open: false })}
        onPublished={next => {
          applyList(next);
          setEditor({ open: false });
          setNotice('问卷已发布，学生端将收到新问卷提醒。');
        }} />

      <QuestionnaireResultsDialog open={resultsId !== null} questionnaireId={resultsId}
        onClose={() => setResultsId(null)} />
    </section>
  );
}
