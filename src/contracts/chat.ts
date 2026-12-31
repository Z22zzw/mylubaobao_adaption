import type { WorkshopActivity, WorkshopStreamEvent } from './installed-skills.ts';
import type { SkillId, SkillRun } from './skills.ts';

export const chatLimits = {
  historyPage: 30,
  turnPage: 40,
  contextTurns: 24,
  promptLength: 12_000,
  textBytes: 64 * 1024,
  imageBytes: 2 * 1024 * 1024,
  attachmentBytes: 4 * 1024 * 1024,
  attachmentCount: 3,
  requestBytes: 6 * 1024 * 1024,
  contextTextBytes: 128 * 1024,
  contextImageBytes: 4 * 1024 * 1024,
  imageSide: 4096,
  imagePixels: 8_000_000,
} as const;

export type ChatAttachmentMime = 'text/plain' | 'image/png' | 'image/jpeg';
export type ChatTurnStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface ChatAttachmentInput {
  name: string;
  data: string;
  mime: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mime: ChatAttachmentMime;
  size: number;
}

export interface ChatConversation {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatTurn {
  id: string;
  conversationId: string;
  providerId: string;
  providerRevision: number;
  modelId: string;
  prompt: string;
  attachments: ChatAttachment[];
  output: string;
  status: ChatTurnStatus;
  error: string | null;
  createdAt: number;
  workshop?: WorkshopActivity[];
}

export interface ChatHistoryPage {
  conversations: ChatConversation[];
  page: number;
  hasMore: boolean;
}

export interface ChatConversationDetail {
  conversation: ChatConversation;
  turns: ChatTurn[];
  hasOlder: boolean;
}

export type ChatStreamEvent = { type: 'turn' | 'final'; turn: ChatTurn }
  | { type: 'delta'; turnId: string; text: string }
  | { type: 'skill-start'; turnId: string; skillId: SkillId; requestId: string }
  | { type: 'skill-result'; turnId: string; run: SkillRun }
  | WorkshopStreamEvent;
