import { useEffect, useRef, useState } from 'react';
import { Button, Segmented } from '../../components/ui/controls.tsx';
import type { MeetingSnapshot } from '../../contracts/meeting.ts';
import type { AssignmentExportRow } from '../../contracts/submission-export.ts';
import { assignmentApi, assignmentErrorMessage } from '../archive/assignment-api.ts';
import { MeetingInteractionPanel } from '../meeting/meeting-interaction-panel.tsx';
import type { useInteractionEntrySetup } from '../meeting/use-interaction-entry-setup.ts';
import type { MeetingSession } from '../meeting/use-meeting-session.ts';
import { AdminQuestionnairePanel } from './admin-questionnaire-panel.tsx';
import { ClassworkSettings } from './classwork-settings.tsx';

const timeFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

/** 控台「作业」：随堂作业 / 问卷调查分段。随堂作业含学习生开关、发布/撤回与本场提交；问卷调查见 AdminQuestionnairePanel。 */
export function AdminClassworkPanel({ meeting, session, entrySetup, entryVersion, entryNotice, blocked }: {
  meeting: MeetingSnapshot;
  session: MeetingSession;
  entrySetup: ReturnType<typeof useInteractionEntrySetup>;
  entryVersion: string | null;
  entryNotice: string;
  blocked: boolean;
}) {
  const meetingId = meeting.id;
  const [view, setView] = useState<'classwork' | 'questionnaire'>('classwork');
  const [rows, setRows] = useState<AssignmentExportRow[] | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const signature = useRef('');

  useEffect(() => {
    let alive = true;
    let timer = 0;
    async function refresh() {
      const controller = new AbortController();
      try {
        const next = await assignmentApi.meetingStream(meetingId, controller.signal);
        if (!alive) return;
        const key = next.map(row => `${row.submittedAt}:${row.name}:${row.title}`).join('\u0000');
        if (key !== signature.current) {
          signature.current = key;
          setRows(next);
        }
        setError('');
      } catch (cause) {
        if (alive && (cause as Error)?.name !== 'AbortError') setError(assignmentErrorMessage(cause, '无法读取本场作业提交。'));
      } finally {
        if (alive) timer = window.setTimeout(refresh, 2_000);
      }
    }
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, reload]);

  return (
    <div className="admin-work-scope">
      <div className="admin-work-tabs">
        <Segmented label="作业类型" value={view} onChange={setView}
          options={[{ value: 'classwork', label: '随堂作业' }, { value: 'questionnaire', label: '问卷调查' }]} />
      </div>
      {view === 'questionnaire' ? (
        <AdminQuestionnairePanel meetingId={meetingId} blocked={blocked} />
      ) : (
        <section className="admin-classwork" aria-label="作业">
          {entryNotice && <span id="admin-classwork-entry-notice" hidden>{entryNotice}</span>}
          <div className="admin-classwork-controls">
            <MeetingInteractionPanel meeting={meeting} session={session} active={meeting.phase !== 'ended'} entrySetup={entrySetup} />
            <ClassworkSettings key={`classwork:${entryVersion ?? 'closed'}`} meetingId={meetingId} entryVersion={entryVersion}
              entryUnavailableDescription={entryNotice ? 'admin-classwork-entry-notice' : undefined} blocked={blocked} />
          </div>
          <h3 className="admin-subhead">本场提交{rows ? ` · ${rows.length} 份` : ''}</h3>
          {error && <div className="course-panel-actions">
            <p className="meeting-hint" role="alert">{error}</p>
            <Button onClick={() => setReload(current => current + 1)}>重试读取</Button>
          </div>}
          {rows === null && !error && <p className="meeting-hint" role="status">正在读取作业提交…</p>}
          {rows && (rows.length ? (
            <ol className="admin-work-list" aria-label="本场作业提交">
              {rows.map((row, index) => (
                <li key={`${row.submittedAt}:${row.name}:${row.title}:${index}`} className="admin-work-item">
                  <div className="admin-work-head">
                    <strong>{row.name || '未署名'}</strong>
                    {row.className && <span>{row.className}</span>}
                    <time dateTime={new Date(row.submittedAt).toISOString()}>{timeFormat.format(new Date(row.submittedAt))}</time>
                  </div>
                  {row.title && <p className="admin-work-title">{row.title}</p>}
                  <p className="admin-work-body">{row.body || '未填写内容'}</p>
                </li>
              ))}
            </ol>
          ) : <p className="meeting-hint">本场暂无作业提交。</p>)}
        </section>
      )}
    </div>
  );
}
