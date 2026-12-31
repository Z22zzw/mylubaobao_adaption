/** 2027-01-01 企业家共学活动：后台操作端与大屏放映端共用的契约。 */

export type EventSegmentStatus = 'upcoming' | 'active' | 'done';

export interface EventSegment {
  id: string;
  meetingId: string;
  title: string;
  speaker: string;
  sortOrder: number;
  status: EventSegmentStatus;
  startedAt: number | null;
  endedAt: number | null;
}

/** 四个固定思考维度，按用户指定的共学视角组织，非纪要纲要。 */
export interface EventReflectionContent {
  insight: string;
  mindset: string;
  practice: string;
  nextSteps: string;
  /** 事实性表述对应的定稿字幕短引用；主观推论不放入这里。 */
  facts: string[];
}

export const reflectionDimensions = [
  { key: 'insight', label: '新的认识和启发' },
  { key: 'mindset', label: '触动或改变了我原有思维方式' },
  { key: 'practice', label: '联系经营实践，值得重新审视的问题' },
  { key: 'nextSteps', label: '接下来可以进一步思考和尝试' },
] as const satisfies ReadonlyArray<{ key: keyof Omit<EventReflectionContent, 'facts'>; label: string }>;

export type EventReflectionStatus = 'draft' | 'confirmed' | 'published';

export interface EventReflection {
  id: string;
  meetingId: string;
  segmentId: string | null;
  kind: 'segment' | 'day';
  status: EventReflectionStatus;
  content: EventReflectionContent;
  /** 生成时的输入覆盖范围，用于追溯，不用于渲染。 */
  source: { fromMs: number; toMs: number; segments: number };
  revision: number;
  createdAt: number;
  confirmedAt: number | null;
}

export type EventScreenArea = 'interaction' | 'summary' | 'both';

export interface EventScreenState {
  meetingId: string;
  activeSegmentId: string | null;
  area: EventScreenArea;
  featuredQuestionId: string | null;
  featuredReflectionId: string | null;
  /** 大屏是否展示实时字幕；关闭只影响展示，不影响后台采集与 AI 输入。 */
  showCaptions: boolean;
  /** 结束环节时是否自动生成共学感悟草稿；草稿始终需人工确认后才上屏。 */
  autoReflection: boolean;
  revision: number;
  updatedAt: number;
}

export interface EventAutoReflectionNotice {
  status: 'generated' | 'failed' | 'skipped';
  reflectionId?: string;
  message?: string;
}

export interface EventCommentTarget {
  id: string;
  text: string;
}

export interface EventParticipantState {
  enabled: boolean;
  targets: EventCommentTarget[];
  comments: EventComment[];
  revision: number;
}

export interface EventComment {
  id: string;
  meetingId: string;
  targetId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

export interface EventQuestionCluster {
  id: string;
  meetingId: string;
  segmentId: string | null;
  title: string;
  summary: string;
  questionIds: string[];
  participantCount: number;
  revision: number;
  updatedAt: number;
}

export interface EventState {
  screen: EventScreenState;
  segments: EventSegment[];
  reflections: EventReflection[];
  clusters: EventQuestionCluster[];
  comments: EventComment[];
  revision: number;
  /** 最近一次环节结束自动生成的处理结果，仅用于如实反馈，不持久化。 */
  autoReflectionNotice?: EventAutoReflectionNotice;
}

export const eventTextLimits = {
  segmentTitle: 60,
  commentLength: 300,
  reflectionField: 600,
} as const;
