import type { ArchiveEvidence } from '../../../contracts/meeting-materials.ts';
import type { createCaptionService } from '../captions/caption-service.ts';
import type { createMeetingStore } from '../meetings/meeting-service.ts';
import type { createMinutesService } from '../minutes/minutes-service.ts';

type Sources = {
  readLatestArchive: ReturnType<typeof createMeetingStore>['readLatestArchive'];
  readVersion: ReturnType<typeof createMinutesService>['readVersion'];
  readFinalized: ReturnType<typeof createCaptionService>['readFinalized'];
};

const maxSections = 6;
const maxCaptionLength = 360;
const maxMinutesLength = 2_400;

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return { text, truncated: false };
  // Avoid splitting an astral character when clipping UTF-16.
  const next = text.charCodeAt(limit);
  const end = next >= 0xdc00 && next <= 0xdfff ? limit - 1 : limit;
  return { text: text.slice(0, end), truncated: true };
}

export function createLatestMeetingMaterialsReader({ readLatestArchive, readVersion, readFinalized }: Sources) {
  return (): ArchiveEvidence | null => {
    const meeting = readLatestArchive();
    if (!meeting) return null;
    const { id, topic, endedAt } = meeting;
    const minutes = readVersion(id);
    const { segments, incomplete } = readFinalized(id, 0, maxSections + 1, 'archive');
    return {
      meetingId: id, topic, endedAt,
      minutes: minutes && { kind: minutes.kind, ...excerpt(minutes.text, maxMinutesLength) },
      transcript: {
        sections: segments.slice(0, maxSections).map(({ startMs, endMs, text }) => ({
          startMs, endMs, ...excerpt(text, maxCaptionLength),
        })),
        incomplete, hasMore: segments.length > maxSections,
      },
    };
  };
}
