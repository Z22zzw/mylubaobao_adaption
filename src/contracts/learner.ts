export const learnerFieldLength = 1_000;

export interface LearnerValues {
  learned: string;
  acquired: string;
  reflection: string;
}

export interface LearnerSubmission {
  values: LearnerValues;
  revision: number;
  updatedAt: number;
}

export interface ParticipantLearnerProfile {
  record: LearnerSubmission | null;
  canEdit: boolean;
}

export interface LearnerArchiveRecord extends LearnerSubmission {
  meetingId: string;
  meetingTopic: string;
}

export interface LearnerArchivePage {
  records: LearnerArchiveRecord[];
  page: number;
  hasMore: boolean;
}
