import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/controls.tsx';
import { Drawer } from '../../components/ui/drawer.tsx';
import type { LearnerArchivePage, LearnerValues } from '../../contracts/learner.ts';
import { studentApi, studentErrorText } from './student-api.ts';

const learnerLabels: Record<keyof LearnerValues, string> = {
  learned: '学｜学到了什么', acquired: '习｜习得了什么', reflection: '生｜学习感受',
};
const learnerFields = Object.keys(learnerLabels) as (keyof LearnerValues)[];
const updatedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

type Query = { page: number };
type Result = { query: Query } & ({ data: LearnerArchivePage } | { error: string });

export function StudentLearnerDrawer({ studentId, name, studentClass, onClose }: {
  studentId: string; name: string; studentClass: string; onClose: () => void;
}) {
  const [query, setQuery] = useState<Query>({ page: 1 });
  const [result, setResult] = useState<Result | null>(null);
  const current = result?.query === query ? result : null;
  const page = current && 'data' in current ? current.data : null;
  const lastPage = result && 'data' in result ? result.data : null;

  useEffect(() => {
    const controller = new AbortController();
    const fallback = '无法读取该学生的学习生记录，请重试。';
    void studentApi.learner(studentId, query.page, controller.signal).then(data => {
      if (!controller.signal.aborted) {
        const valid = data?.page === query.page && Array.isArray(data.records) && typeof data.hasMore === 'boolean';
        setResult(valid ? { query, data } : { query, error: fallback });
      }
    }, error => {
      if (!controller.signal.aborted) setResult({ query, error: studentErrorText(error, fallback) });
    });
    return () => controller.abort();
  }, [studentId, query]);

  return <Drawer label={`${name}的学习生`} open onClose={onClose} className="student-learner-drawer">
    {studentClass && <p className="small muted student-learner-class">{studentClass}</p>}
    {!current && <p className="small muted" role="status">正在读取学习生记录…</p>}
    {current && 'error' in current && <div className="student-inline-actions">
      <p className="small" role="alert">{current.error}</p>
      <Button onClick={() => setQuery({ page: query.page })}>重试读取</Button>
    </div>}
    {page && (page.records.length ? <ul className="archive-records" role="list" aria-label="学习生记录">
      {page.records.map(record => (
        <li className="card student-learner-record" key={record.meetingId}>
          <h3>{record.meetingTopic || '未命名会议'}</h3>
          <p className="small muted">更新于 <time dateTime={new Date(record.updatedAt).toISOString()}>{updatedTime.format(record.updatedAt)}</time></p>
          <dl className="archive-record-data">
            {learnerFields.map(field => <div key={field}>
              <dt>{learnerLabels[field]}</dt><dd>{record.values[field] || '—'}</dd>
            </div>)}
          </dl>
        </li>
      ))}
    </ul> : <p className="small muted">暂无学习生记录。</p>)}
    {(query.page > 1 || lastPage?.hasMore || (lastPage && lastPage.page > 1)) && (
      <nav className="student-pagination" aria-label="学习生记录分页">
        <Button disabled={!current || query.page <= 1} onClick={() => setQuery({ page: query.page - 1 })}>上一页</Button>
        <span className="small muted">第 {query.page} 页</span>
        <Button disabled={!page?.hasMore} onClick={() => setQuery({ page: query.page + 1 })}>下一页</Button>
      </nav>
    )}
  </Drawer>;
}
