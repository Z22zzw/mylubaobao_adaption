import { useEffect, useRef, useState } from 'react';
import type { InteractionQuestion } from '../../contracts/interaction.ts';
import type { AssignmentExportRow } from '../../contracts/submission-export.ts';
import { SpeakerAvatar } from '../../components/ui/speaker-avatar.tsx';
import { assignmentApi, assignmentErrorMessage } from '../archive/assignment-api.ts';
import { interactionApi } from './meeting-api.ts';
import { groupClasswork } from './classwork-group.ts';

const classworkTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/**
 * 课堂作业卡片流（纯展示、只读）：讲台「作业」画面档与结束态 30/70 分栏右栏共用。
 * 讲台与监看都是只读画面：卡片不是按钮、不展开详情，也不提供来源切换；操作只在控台与档案库进行。
 */
export function ClassworkBoard({ meetingId, onToggleExpand }: { meetingId: string; onToggleExpand?: () => void }) {
  const [rows, setRows] = useState<AssignmentExportRow[]>([]);
  const [questions, setQuestions] = useState<InteractionQuestion[]>([]);
  const [reflections, setReflections] = useState<InteractionQuestion[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const signature = useRef('');

  useEffect(() => {
    let active = true;
    let timer = 0;
    signature.current = '';
    setRows([]);
    setQuestions([]);
    setReflections([]);
    setError('');
    setLoading(true);
    async function refresh() {
      const controller = new AbortController();
      try {
        const [nextRows, messagePage] = await Promise.all([
          assignmentApi.meetingStream(meetingId, controller.signal),
          interactionApi.reflections(meetingId, controller.signal),
        ]);
        if (!active) return;
        const key = [
          nextRows.map(item => `${item.submittedAt}:${item.name}:${item.title}`).join('\u0000'),
          messagePage.items.map(item => `${item.sequence}:${item.kind ?? ''}`).join(','),
        ].join('|');
        if (key !== signature.current) {
          signature.current = key;
          // 本场全部发言由 `/reflections` 统一返回并附服务端分类（kind），提问与心得各自分流，
          // 避免同一发言同时计入卡片脚注与详情导致重复计数。
          setRows(nextRows);
          setQuestions(messagePage.items.filter(item => item.kind === 'question'));
          setReflections(messagePage.items.filter(item => item.kind === 'reflection'));
        }
        setError('');
      } catch (cause) {
        if (active && (cause as Error)?.name !== 'AbortError') {
          setError(assignmentErrorMessage(cause, '暂时无法读取课堂作业。'));
        }
      } finally {
        setLoading(false);
        // 本场每 2 秒跟随新提交；只读画面不提供切换。
        if (active) timer = window.setTimeout(() => void refresh(), 2_000);
      }
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [meetingId]);

  // 一个学生一张详情入口：多次提交仍归档到同一学生，但卡片流按每一条提交出卡，
  // 这样多条作业并发时每道题都有独立展示位（头像 + 姓名 + 题目 + 正文）。
  const students = groupClasswork(rows, questions, reflections);
  const cards = students.flatMap(student => student.submissions.map((row, index) => ({
    key: `${student.key}\u0000${row.id}\u0000${index}`,
    student, row,
  }))).sort((a, b) => (b.row.submittedAt ?? 0) - (a.row.submittedAt ?? 0));

  return (
    <section className="canvas-minutes-board paused-classwork-board" role="region" aria-label="本场课堂作业">
      <div className="minutes-board-head">
        <span className="paused-classwork-label">本场作业</span>
        <span className="minutes-board-actions">
          {!!cards.length && <span className="paused-classwork-count">{cards.length} 份 · {students.length} 人</span>}
          {onToggleExpand && <button type="button" className="minutes-expand-toggle" aria-label="收起总结"
            onPointerDown={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); onToggleExpand(); }}><span>收起</span></button>}
        </span>
      </div>
      {error ? <div className="minutes-empty" role="alert">{error}</div> : loading ? (
        <div className="minutes-empty">正在读取课堂作业…</div>
      ) : cards.length ? (
        <ol className="paused-classwork-list">
          {cards.map(({ key, student, row }) => (
            <li key={key} className="paused-classwork-card">
              <div className="classwork-card">
                <span className="classwork-card-head">
                  <SpeakerAvatar name={student.name} asset={row.avatar} className="classwork-card-avatar" />
                  <span className="classwork-card-person">
                    <strong className="classwork-card-name">{student.name || '未署名'}</strong>
                    {student.className && <em className="classwork-card-class">{student.className}</em>}
                  </span>
                  <time className="classwork-card-time" dateTime={new Date(row.submittedAt).toISOString()}>
                    {classworkTime.format(row.submittedAt)}
                  </time>
                </span>
                <span className="classwork-card-title">{row.title || '未命名作业'}</span>
                <span className="classwork-card-body">{row.body || '未填写内容'}</span>
                <span className="classwork-card-foot">
                  <span>{student.submissions.length > 1 ? `共 ${student.submissions.length} 份` : '1 份'}</span>
                  <span>{student.questions.length} 提问 · {student.reflections.length} 心得</span>
                </span>
              </div>
            </li>
          ))}
        </ol>
      ) : <div className="minutes-empty">本场暂无课堂作业提交</div>}
    </section>
  );
}
