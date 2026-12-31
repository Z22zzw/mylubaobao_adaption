import type { MeetingSnapshot } from '../../contracts/meeting.ts';
import { Switch } from '../../components/ui/controls.tsx';
import './interaction-settings.css';
import type { MeetingSession } from './use-meeting-session.ts';
import type { useInteractionEntrySetup } from './use-interaction-entry-setup.ts';

/**
 * 学习生开关：随堂作业与学习生同属手机端学生功能，统一收在控台「作业」视图。
 */
export function MeetingInteractionPanel({ meeting, session, active, entrySetup }: {
  meeting: MeetingSnapshot; session: MeetingSession; active: boolean;
  entrySetup: ReturnType<typeof useInteractionEntrySetup>;
}) {
  const {
    entry, pending, error, actionError,
    learnerEnabled, learnerPending, changeLearner,
  } = entrySetup;
  const live = meeting.phase !== 'ended';
  const blocked = session.commandPending || !!session.failure;
  const interactionWriteDisabled = pending || learnerPending || blocked || !!error || !!actionError;
  const notice = meeting.phase === 'ended' ? '本课程已结束'
    : !live || !active ? '请先上课'
      : pending ? '更新中…' : '';
  const lanUnavailableDescription = notice ? 'interaction-live-notice' : undefined;

  return (
    <>
      {notice && <span id="interaction-live-notice" hidden>{notice}</span>}
      <div className="settings-row interaction-setting">
        <span>学习生</span>
        {learnerPending && <span className="interaction-setting-status small muted" role="status">更新中…</span>}
        <Switch label="学习生" checked={learnerEnabled} disabled={!entry || interactionWriteDisabled}
          describedBy={lanUnavailableDescription} onChange={on => void changeLearner(on)} />
      </div>
    </>
  );
}
