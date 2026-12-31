import type { ArchiveEvidence } from './meeting-materials.ts';

export const installedSkillContentBytes = 32 * 1024;
export const workshopToolIds = [
  'read_current_meeting_overview',
  'read_latest_meeting_archive',
  'read_latest_meeting_materials',
] as const;

export type WorkshopToolId = typeof workshopToolIds[number];

export interface InstalledSkill {
  id: string;
  description: string;
  allowedTools: WorkshopToolId[];
  installedAt: number;
  enabled: boolean;
}

export type WorkshopActivity =
  | { type: 'skill-loaded'; skill: Pick<InstalledSkill, 'id' | 'description'> }
  | { type: 'archive-evidence'; evidence: ArchiveEvidence };

export type WorkshopStreamEvent = WorkshopActivity & { turnId: string };
