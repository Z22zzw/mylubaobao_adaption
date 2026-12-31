import { useEffect, useState } from 'react';
import { Segmented } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import type { QuestionnaireQuestionStat, QuestionnaireResults } from '../../contracts/questionnaires.ts';
import { questionnaireApi } from './questionnaire-api.ts';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '不足 1 秒';
  const total = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

function initialOf(name: string): string {
  return [...(name.trim() || '?')][0] ?? '?';
}

function QuestionStat({ stat }: { stat: QuestionnaireQuestionStat }) {
  const [expanded, setExpanded] = useState(false);
  if (stat.type === 'single' || stat.type === 'multi') {
    const options = stat.options ?? [];
    const meta = stat.type === 'multi'
      ? `多选 · ${stat.answered} 人作答${stat.averageSelected !== undefined ? ` · 人均选 ${stat.averageSelected} 项` : ''} · 未作答 ${stat.unanswered} 人`
      : `单选 · 未作答 ${stat.unanswered} 人`;
    return (
      <section className="q-stat" aria-label={`第 ${stat.ordinal} 题 ${stat.title}`}>
        <header className="q-stat-head">
          <span className="q-question-no">{stat.ordinal}</span>
          <h3>{stat.title}</h3>
        </header>
        <p className="small muted q-stat-meta">{meta}</p>
        <ul className="q-stat-options">
          {options.map((option, index) => (
            <li key={index} className="q-bar-row">
              <span className="q-bar-label">{option.label}</span>
              <span className="q-bar-track" aria-hidden="true">
                <span className="q-bar-fill" style={{ width: `${option.percent}%` }} />
              </span>
              <span className="q-bar-value">{option.count} 人 · {option.percent}%</span>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  if (stat.type === 'scale') {
    return (
      <section className="q-stat" aria-label={`第 ${stat.ordinal} 题 ${stat.title}`}>
        <header className="q-stat-head">
          <span className="q-question-no">{stat.ordinal}</span>
          <h3>{stat.title}</h3>
        </header>
        <p className="small muted q-stat-meta">评分 · {stat.answered} 人作答 · 未作答 {stat.unanswered} 人</p>
        <div className="q-scale-summary">
          <div className="q-scale-average">
            <strong>{stat.average ?? '—'}</strong>
            <span className="small muted">/ 5 均分</span>
          </div>
          <ul className="q-scale-dist">
            {(stat.distribution ?? []).map(bucket => (
              <li key={bucket.value} className="q-bar-row">
                <span className="q-bar-label">{bucket.value} 分</span>
                <span className="q-bar-track" aria-hidden="true">
                  <span className="q-bar-fill" style={{ width: `${bucket.percent}%` }} />
                </span>
                <span className="q-bar-value">{bucket.count} 人 · {bucket.percent}%</span>
              </li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  const answers = stat.answers ?? [];
  const visible = expanded ? answers : answers.slice(0, 5);
  return (
    <section className="q-stat" aria-label={`第 ${stat.ordinal} 题 ${stat.title}`}>
      <header className="q-stat-head">
        <span className="q-question-no">{stat.ordinal}</span>
        <h3>{stat.title}</h3>
      </header>
      <p className="small muted q-stat-meta">简答 · {stat.answered} 条作答 · 未作答 {stat.unanswered} 人</p>
      {answers.length === 0 ? <p className="small muted">暂无作答。</p> : (
        <ul className="q-text-answers">
          {visible.map((answer, index) => (
            <li key={index} className="q-text-answer">
              <span className="q-avatar" aria-hidden="true">{initialOf(answer.name)}</span>
              <div className="q-text-answer-body">
                <p className="q-text-answer-who">
                  <b>{answer.name}</b>
                  {answer.className && <span className="muted">{answer.className}</span>}
                  <time className="muted" dateTime={new Date(answer.submittedAt).toISOString()}>{timeFormat.format(answer.submittedAt)}</time>
                </p>
                <p className="q-text-answer-text">{answer.text}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {answers.length > 5 && (
        <button type="button" className="q-link" onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起' : `展开全部 ${answers.length} 条`}
        </button>
      )}
    </section>
  );
}

export function QuestionnaireResultsDialog({ open, questionnaireId, onClose }: {
  open: boolean;
  questionnaireId: string | null;
  onClose: () => void;
}) {
  const [results, setResults] = useState<QuestionnaireResults | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'stats' | 'roster'>('stats');

  useEffect(() => {
    if (!open || !questionnaireId) return;
    setTab('stats');
    setResults(null);
    setError('');
    let alive = true;
    let timer = 0;
    let signature = '';
    const controller = new AbortController();
    async function load() {
      try {
        const next = await questionnaireApi.results(questionnaireId!, controller.signal);
        if (!alive) return;
        const key = `${next.total}|${next.roster.submitted.length}|${next.questionnaire.status}|${next.stats.map(stat => `${stat.answered}:${stat.answers?.length ?? 0}`).join(',')}`;
        if (key !== signature) {
          signature = key;
          setResults(next);
        }
        setError('');
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') {
          setError(questionnaireApi.errorMessage(cause, '无法读取问卷结果。'));
        }
      } finally {
        if (alive) timer = window.setTimeout(() => void load(), 2_000);
      }
    }
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, questionnaireId]);

  const title = results?.questionnaire.title ?? '问卷结果';
  const status = results ? (results.questionnaire.status === 'published' ? '已发布' : '已撤回') : '';
  const metaLine = results
    ? `${status} · 已回收 ${results.total} 份 · 名单 ${results.rosterTotal} 人 · 平均用时 ${formatDuration(results.avgDurationMs)}`
    : '';

  return (
    <Dialog label={`问卷结果：${title}`} open={open} onDismiss={onClose} className="q-dialog q-dialog-results">
      <div className="q-results">
        <div className="q-results-head">
          <div className="q-results-title">
            <h3>{title}</h3>
            {results && <p className="small muted q-results-meta">{metaLine}</p>}
          </div>
          {questionnaireId && (
            <a className="btn q-export" href={questionnaireApi.exportUrl(questionnaireId)} download>导出 Excel</a>
          )}
        </div>
        {error && <p className="q-form-error" role="alert">{error}</p>}
        {!results && !error && <p className="small muted" role="status">正在读取问卷结果…</p>}
        {results && results.total === 0 && (
          <p className="meeting-hint">还没有人提交，回收数据会实时出现在这里。</p>
        )}
        {results && (
          <>
            <div className="q-results-tabs">
              <Segmented label="结果视图" value={tab} onChange={setTab}
                options={[{ value: 'stats', label: '题目统计' }, { value: 'roster', label: '提交名单' }]} />
            </div>
            {tab === 'stats' && (
              <div className="q-stats">
                {results.stats.map(stat => <QuestionStat key={stat.questionId} stat={stat} />)}
              </div>
            )}
            {tab === 'roster' && (
              <div className="q-roster">
                <h4 className="q-roster-head">已提交 · {results.roster.submitted.length} 人</h4>
                {results.roster.submitted.length === 0 ? <p className="small muted">还没有人提交。</p> : (
                  <ol className="q-roster-list">
                    {results.roster.submitted.map((row, index) => (
                      <li key={index} className="q-roster-row">
                        <span className="q-avatar" aria-hidden="true">{initialOf(row.name)}</span>
                        <span className="q-roster-name"><b>{row.name}</b>{row.className && <span className="muted">{row.className}</span>}</span>
                        <span className="q-roster-side">
                          <time className="muted" dateTime={new Date(row.submittedAt).toISOString()}>{timeFormat.format(row.submittedAt)}</time>
                          <span className="muted">用时 {formatDuration(row.durationMs)}</span>
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
                {results.roster.missing.length > 0 && (
                  <details className="q-missing">
                    <summary>未提交 {results.roster.missing.length} 人</summary>
                    <ul className="q-missing-list">
                      {results.roster.missing.map((row, index) => (
                        <li key={index}>{row.name}{row.className ? ` · ${row.className}` : ''}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
