import type { MeetingPhase } from './meeting.ts';

export function normalizeVoiceCommand(text: string) {
  return text.replace(/\s+/gu, '').replace(/[。．.!！?？]+$/u, '');
}

type LifecycleDefinition = {
  id: `meeting.${string}`;
  label: string;
  phases: readonly MeetingPhase[];
  permission: 'local-admin';
  confirmation: 'in-progress' | 'none';
  settlesRecording: boolean;
};

export const meetingLifecycleActions = {
  start: { id: 'meeting.start', label: '上课', phases: ['draft'], permission: 'local-admin', confirmation: 'none', settlesRecording: false },
  pause: { id: 'meeting.pause', label: '下课', phases: ['running'], permission: 'local-admin', confirmation: 'none', settlesRecording: true },
  resume: { id: 'meeting.resume', label: '继续上课', phases: ['paused'], permission: 'local-admin', confirmation: 'none', settlesRecording: false },
  end: { id: 'meeting.end', label: '结束会议', phases: ['running', 'paused'], permission: 'local-admin', confirmation: 'none', settlesRecording: true },
  exit: { id: 'meeting.exit', label: '结束课程', phases: ['draft', 'running', 'paused', 'ended'], permission: 'local-admin', confirmation: 'in-progress', settlesRecording: true },
} as const satisfies Record<string, LifecycleDefinition>;

export type MeetingLifecycleAction = keyof typeof meetingLifecycleActions;
export type MeetingActionId = typeof meetingLifecycleActions[MeetingLifecycleAction]['id'];

export function isMeetingLifecycleAction(value: unknown): value is MeetingLifecycleAction {
  return typeof value === 'string' && Object.hasOwn(meetingLifecycleActions, value);
}

export function isMeetingActionAllowed(action: MeetingLifecycleAction, phase: MeetingPhase) {
  const phases: readonly MeetingPhase[] = meetingLifecycleActions[action].phases;
  return phases.includes(phase);
}
