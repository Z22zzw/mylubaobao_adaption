import { isMeetingActionAllowed, meetingLifecycleActions, normalizeVoiceCommand, type MeetingLifecycleAction } from '../../contracts/actions.ts';
import type { MeetingAction, MeetingSnapshot } from '../../contracts/meeting.ts';

type Context = Pick<MeetingSnapshot, 'id' | 'revision' | 'phase'>;
export type MeetingActionResult = { status: 'completed'; snapshot: MeetingSnapshot } | { status: 'rejected'; message: string };
export type MeetingActionConfirmation = { status: 'confirmation-required'; confirm: () => Promise<MeetingActionResult> };
type Dependencies = {
  readCurrent: () => Context | null;
  dispatch: (action: MeetingAction, meetingId: string, revision: number) => Promise<MeetingSnapshot | null>;
  transitionRecording: (meetingId: string, commit: () => Promise<MeetingSnapshot | null>) => Promise<MeetingSnapshot | null>;
};

const changed = '当前会议或状态已更新，请重新操作。';
const reject = (message: string): MeetingActionResult => ({ status: 'rejected', message });
const lifecycleActions = Object.keys(meetingLifecycleActions) as MeetingLifecycleAction[];
export function matchPdfPageVoiceCommand(text: string) {
  switch (normalizeVoiceCommand(text)) {
    case '上一页': return -1;
    case '下一页': return 1;
    default: return null;
  }
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function parseRequest(value: unknown) {
  if (!exactObject(value, ['id', 'params']) || !exactObject(value.params, ['meetingId'])) return null;
  const { meetingId } = value.params;
  if (typeof meetingId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(meetingId)) return null;
  const action = lifecycleActions.find(key => meetingLifecycleActions[key].id === value.id);
  return action ? { action, meetingId } : null;
}

export function createMeetingActionRunner({ readCurrent, dispatch, transitionRecording }: Dependencies) {
  return {
    async run(input: unknown): Promise<MeetingActionResult | MeetingActionConfirmation> {
      const request = parseRequest(input);
      if (!request) return reject('会议动作或参数无效。');
      const { action, meetingId } = request;
      const current = readCurrent();
      if (!current || current.id !== meetingId) return reject(changed);
      if (!isMeetingActionAllowed(action, current.phase)) return reject('当前会议状态不支持此操作。');

      const { revision, phase } = current;
      const definition = meetingLifecycleActions[action];
      const isCurrent = () => {
        const latest = readCurrent();
        return latest?.id === meetingId && latest.revision === revision && latest.phase === phase;
      };

      async function execute(): Promise<MeetingActionResult> {
        if (!isCurrent()) return reject(changed);
        const commit = () => isCurrent() ? dispatch({ action }, meetingId, revision) : Promise.resolve(null);
        const snapshot = definition.settlesRecording ? await transitionRecording(meetingId, commit) : await commit();
        if (snapshot) return { status: 'completed', snapshot };
        return reject(isCurrent() ? '会议动作未得到确认，请查看当前状态。' : changed);
      }

      if (definition.confirmation !== 'in-progress' || (phase !== 'running' && phase !== 'paused')) return execute();
      let confirmed = false;
      return {
        status: 'confirmation-required',
        confirm: () => {
          if (confirmed) return Promise.resolve(reject('本次确认已使用，请重新操作。'));
          confirmed = true;
          return execute();
        },
      };
    },
  };
}
