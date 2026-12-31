export const latestMeetingMaterialsTool = 'read_latest_meeting_materials';

type TextExcerpt = { text: string; truncated: boolean };

export interface ArchiveEvidence {
  meetingId: string;
  topic: string;
  endedAt: number | null;
  minutes: (TextExcerpt & { kind: 'incremental' | 'final' }) | null;
  transcript: {
    sections: (TextExcerpt & { startMs: number; endMs: number })[];
    incomplete: boolean;
    hasMore: boolean;
  };
}
