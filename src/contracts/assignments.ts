import type { MeetingPhase } from './meeting.ts';

export const assignmentLimits = { titleLength: 120, bodyLength: 4000 } as const;

export interface AssignmentInput {
  studentId: string;
  meetingId: string | null;
  title: string;
  body: string;
  submittedAt: number;
}

export interface CreateAssignment extends AssignmentInput {
  requestId: string;
  meetingId: string;
}

export interface UpdateAssignment extends AssignmentInput {
  expectedRevision: number;
}

export interface AssignmentSummary extends Omit<AssignmentInput, 'body'> {
  id: string;
  revision: number;
  studentName: string;
  studentClass: string;
  meetingTitle: string;
}

export interface AssignmentRecord extends AssignmentSummary {
  body: string;
  publication?: ClassworkPublication;
}

export interface AssignmentPage {
  records: AssignmentSummary[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AssignmentStudentOption {
  id: string;
  name: string;
  className: string;
}

export interface AssignmentMeetingOption {
  id: string;
  title: string;
  phase: Exclude<MeetingPhase, 'draft'>;
  startedAt: number | null;
}

interface OptionPage<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AssignmentOptions {
  students: OptionPage<AssignmentStudentOption>;
  meetings: OptionPage<AssignmentMeetingOption>;
}

export interface ClassworkPublication {
  id: string;
  title: string;
  instructions: string;
  publishedAt: number;
}

export interface ClassworkStatus {
  enabled: boolean;
  /** 最新一条未撤回作业（兼容旧客户端与测试）；等价于 publications[0]。 */
  publication?: ClassworkPublication;
  /** 本场全部未撤回作业，按发布时间倒序（最新在前）。 */
  publications: ClassworkPublication[];
}

export type ParticipantClassworkState = {
  bound: boolean;
  publication?: ClassworkPublication;
  publications: ClassworkPublication[];
  /** 当前绑定学生已提交过作业的题目编号（用于手机端标记「已提交 / 待提交」）。 */
  submittedPublicationIds: string[];
} | null;
export type ParticipantClassworkRecord = Pick<AssignmentRecord, 'id' | 'title' | 'body' | 'submittedAt'>;

export interface ParticipantClassworkPage extends Omit<AssignmentPage, 'records'> {
  records: ParticipantClassworkRecord[];
}
