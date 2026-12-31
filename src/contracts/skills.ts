import type { MeetingPhase } from './meeting.ts';

export const meetingOverviewSkillId = 'meeting-overview';
export const latestMeetingArchiveSkillId = 'latest-meeting-archive';

export const skillNames = {
  [meetingOverviewSkillId]: '读取本场会议概况',
  [latestMeetingArchiveSkillId]: '读取最近一场会议档案概况',
} as const;

export type SkillId = keyof typeof skillNames;

export interface MeetingOverview {
  topic: string;
  speaker: string;
  phase: MeetingPhase;
  remainingMs: number;
}

export interface LatestMeetingArchiveOverview {
  topic: string;
  speaker: string;
  startedAt: number | null;
  endedAt: number | null;
  recording: 'none' | 'partial' | 'complete';
  transcript: 'none' | 'partial' | 'complete';
  minutes: 'none' | 'in-progress' | 'draft' | 'final' | 'failed';
}

export interface SkillField {
  name: string;
  label: string;
  type: 'string' | 'integer';
}

export interface SkillDefinition {
  id: SkillId;
  name: string;
  version: string;
  description: string;
  input: SkillField[];
  output: SkillField[];
  tools: string[];
  permissions: string[];
}

interface SkillRunMetadata {
  id: string;
  requestId: string;
  skillVersion: string;
  conversationId: string;
  meetingId: string | null;
  createdAt: number;
  durationMs: number;
}

export type SkillRun = SkillRunMetadata & (
  | { skillId: typeof meetingOverviewSkillId; status: 'completed'; output: MeetingOverview; error: null }
  | { skillId: typeof latestMeetingArchiveSkillId; status: 'completed'; output: LatestMeetingArchiveOverview; error: null }
  | { skillId: SkillId; status: 'failed'; output: null; error: { code: string; message: string } }
);

export interface SkillRunPage {
  runs: SkillRun[];
  hasMore: boolean;
  page: number;
}
