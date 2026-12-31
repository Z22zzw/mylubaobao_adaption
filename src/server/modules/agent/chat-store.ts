import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkshopActivity } from '../../../contracts/installed-skills.ts';
import {
  chatLimits, type ChatAttachment, type ChatConversation, type ChatConversationDetail,
  type ChatHistoryPage, type ChatTurn, type ChatTurnStatus,
} from '../../../contracts/chat.ts';

export interface StoredChatAttachment extends Omit<ChatAttachment, 'id'> {
  bytes: Buffer;
}

export interface ChatTurnInput {
  conversationId: string;
  requestId: string;
  providerId: string;
  providerRevision: number;
  modelId: string;
  prompt: string;
  attachments: StoredChatAttachment[];
  fingerprint: string;
}

type TurnRow = Omit<ChatTurn, 'attachments'>;
type TurnRequestRow = { conversationId: string; fingerprint: string };
type ConversationRow = Omit<ChatConversation, 'title'> & { title: string | null };
type AttachmentRow = ChatAttachment & { bytes: Uint8Array };
type TerminalStatus = Exclude<ChatTurnStatus, 'running'>;

const conversationColumns = 'id, title, created_at AS createdAt, updated_at AS updatedAt';
const turnColumns = `id, conversation_id AS conversationId, provider_id AS providerId,
  provider_revision AS providerRevision, model_id AS modelId, prompt, output,
  status, error, created_at AS createdAt`;
const titleLimit = 48;
const untitled = '新对话';

export class ChatStoreError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function titleFrom(prompt: string) {
  return Array.from(prompt.trim().replace(/\s+/gu, ' ')).slice(0, titleLimit).join('') || untitled;
}

function asConversation(row: ConversationRow): ChatConversation {
  return { ...row, title: row.title ?? untitled };
}

function asTurn(row: TurnRow, attachments: ChatAttachment[]): ChatTurn {
  return { ...row, attachments };
}

function asAttachment({ id, name, mime, size }: ChatAttachment): ChatAttachment {
  return { id, name, mime, size };
}

function requireMatchingRequest(row: TurnRequestRow, conversationId: string, fingerprint: string) {
  if (row.conversationId !== conversationId || row.fingerprint !== fingerprint) {
    throw new ChatStoreError(409, 'REQUEST_ID_CONFLICT', '此请求编号已用于另一条消息，请重新发送。');
  }
}

export function createChatStore(db: DatabaseSync, now = Date.now, enableWorkshop = false) {
  const migration = readFileSync(new URL('../../db/migrations/006-agent-chat.sql', import.meta.url), 'utf8');
  transaction(db, () => {
    db.exec(migration);
    if (enableWorkshop) db.exec(`
      CREATE TABLE IF NOT EXISTS chat_workshop_activity (
        ordinal INTEGER PRIMARY KEY,
        turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
        meeting_id TEXT REFERENCES meetings(id) ON DELETE CASCADE,
        event TEXT NOT NULL CHECK (json_valid(event))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chat_workshop_turn ON chat_workshop_activity(turn_id, ordinal);
      CREATE INDEX IF NOT EXISTS chat_workshop_meeting ON chat_workshop_activity(meeting_id);
    `);
  });

  const insertConversation = db.prepare(`
    INSERT INTO chat_conversations (id, created_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (id) DO NOTHING
  `);
  const selectConversation = db.prepare(`SELECT ${conversationColumns} FROM chat_conversations WHERE id = ?`);
  const selectHistory = db.prepare(`
    SELECT ${conversationColumns} FROM chat_conversations ORDER BY updated_at DESC, ordinal DESC LIMIT ? OFFSET ?
  `);
  const startConversation = db.prepare(`
    UPDATE chat_conversations SET title = COALESCE(title, ?), updated_at = MAX(updated_at, ?) WHERE id = ?
  `);
  const touchConversation = db.prepare('UPDATE chat_conversations SET updated_at = MAX(updated_at, ?) WHERE id = ?');
  const selectTurn = db.prepare(`SELECT ${turnColumns} FROM chat_turns WHERE id = ?`);
  const selectRequest = db.prepare('SELECT conversation_id AS conversationId, fingerprint FROM chat_turns WHERE id = ?');
  const selectCursor = db.prepare('SELECT ordinal FROM chat_turns WHERE conversation_id = ? AND id = ?');
  const selectTurns = db.prepare(`
    SELECT ${turnColumns} FROM chat_turns
    WHERE conversation_id = ? AND (? IS NULL OR ordinal < ?) ORDER BY ordinal DESC LIMIT ?
  `);
  const selectCompleted = db.prepare(`
    SELECT ${turnColumns} FROM chat_turns WHERE conversation_id = ? AND status = 'completed'
    AND (? IS NULL OR (provider_id = ? AND provider_revision = ? AND model_id = ?)) ORDER BY ordinal LIMIT ?
  `);
  const selectRunning = db.prepare("SELECT 1 FROM chat_turns WHERE conversation_id = ? AND status = 'running'");
  const selectRunningProvider = db.prepare("SELECT 1 FROM chat_turns WHERE provider_id = ? AND status = 'running' LIMIT 1");
  const insertTurn = db.prepare(`
    INSERT INTO chat_turns (
      id, conversation_id, provider_id, provider_revision, model_id, prompt, fingerprint, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
  `);
  const selectAttachmentMeta = db.prepare('SELECT id, name, mime, size FROM chat_attachments WHERE turn_id = ? ORDER BY position');
  const selectAttachments = db.prepare('SELECT id, name, mime, size, bytes FROM chat_attachments WHERE turn_id = ? ORDER BY position');
  const insertAttachment = db.prepare(`
    INSERT INTO chat_attachments (id, turn_id, position, name, mime, size, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const writeOutput = db.prepare("UPDATE chat_turns SET output = ? WHERE id = ? AND status = 'running'");
  const settleTurn = db.prepare("UPDATE chat_turns SET status = ?, output = ?, error = ? WHERE id = ? AND status = 'running'");
  const settleInterrupted = db.prepare("UPDATE chat_turns SET status = 'failed', error = ? WHERE status = 'running'");
  const readWorkshop = enableWorkshop
    ? db.prepare('SELECT event FROM chat_workshop_activity WHERE turn_id = ? ORDER BY ordinal') : undefined;
  const insertWorkshop = enableWorkshop ? db.prepare(`
    INSERT INTO chat_workshop_activity (turn_id, meeting_id, event)
    SELECT id, ?, ? FROM chat_turns WHERE id = ? AND status = 'running'
  `) : undefined;

  function requireConversation(id: string): ChatConversation {
    const row = selectConversation.get(id) as ConversationRow | undefined;
    if (!row) throw new ChatStoreError(404, 'NOT_FOUND', '找不到该对话。');
    return asConversation(row);
  }

  function requireTurn(id: string): TurnRow {
    const row = selectTurn.get(id) as TurnRow | undefined;
    if (!row) throw new ChatStoreError(404, 'NOT_FOUND', '找不到该生成请求。');
    return row;
  }

  function present(row: TurnRow): ChatTurn {
    const files = selectAttachmentMeta.all(row.id) as unknown as ChatAttachment[];
    const turn = asTurn(row, files.map(asAttachment));
    const workshop = readWorkshop?.all(row.id).map(({ event }) => JSON.parse(event as string) as WorkshopActivity);
    return workshop?.length ? { ...turn, workshop } : turn;
  }

  return {
    ensureConversation(id: string): ChatConversation {
      const time = now();
      insertConversation.run(id, time, time);
      return requireConversation(id);
    },

    list(page: number): ChatHistoryPage {
      const offset = (page - 1) * chatLimits.historyPage;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(offset)) {
        throw new ChatStoreError(400, 'INVALID_PAGE', '对话历史页码无效。');
      }
      const rows = selectHistory.all(chatLimits.historyPage + 1, offset) as unknown as ConversationRow[];
      return {
        conversations: rows.slice(0, chatLimits.historyPage).map(asConversation),
        page,
        hasMore: rows.length > chatLimits.historyPage,
      };
    },

    detail(id: string, before?: string): ChatConversationDetail {
      const conversation = requireConversation(id);
      const cursor = before === undefined ? null : selectCursor.get(id, before)?.ordinal;
      if (cursor === undefined) throw new ChatStoreError(400, 'INVALID_CURSOR', '找不到该对话中的分页位置。');
      const rows = selectTurns.all(id, cursor, cursor, chatLimits.turnPage + 1) as unknown as TurnRow[];
      return {
        conversation,
        turns: rows.slice(0, chatLimits.turnPage).reverse().map(present),
        hasOlder: rows.length > chatLimits.turnPage,
      };
    },

    hasRunningProvider(id: string): boolean {
      return Boolean(selectRunningProvider.get(id));
    },

    findTurn(id: string): ChatTurn | undefined {
      const row = selectTurn.get(id) as TurnRow | undefined;
      return row && present(row);
    },

    replayTurn(conversationId: string, id: string, fingerprint: string): ChatTurn | undefined {
      const row = selectRequest.get(id) as TurnRequestRow | undefined;
      if (!row) return undefined;
      requireMatchingRequest(row, conversationId, fingerprint);
      return present(requireTurn(id));
    },

    startTurn(input: ChatTurnInput): ChatTurn {
      return transaction(db, () => {
        const { conversationId, requestId, fingerprint, providerId, providerRevision, modelId, prompt, attachments } = input;
        const existing = selectRequest.get(requestId) as TurnRequestRow | undefined;
        if (existing) {
          requireMatchingRequest(existing, conversationId, fingerprint);
          throw new ChatStoreError(409, 'CHAT_TURN_EXISTS', '这条消息已提交，请重新读取对话。');
        }
        requireConversation(conversationId);
        if (selectRunning.get(conversationId)) {
          throw new ChatStoreError(409, 'CHAT_ALREADY_RUNNING', '该对话正在生成回复，请等待或停止生成。');
        }
        const time = now();
        insertTurn.run(requestId, conversationId, providerId, providerRevision, modelId, prompt, fingerprint, time);
        attachments.forEach(({ name, mime, size, bytes }, position) => {
          insertAttachment.run(randomUUID(), requestId, position, name, mime, size, bytes);
        });
        startConversation.run(titleFrom(prompt), time, conversationId);
        return present(requireTurn(requestId));
      });
    },

    recordWorkshopActivity(id: string, activity: WorkshopActivity): boolean {
      const meetingId = activity.type === 'archive-evidence' ? activity.evidence.meetingId : null;
      return insertWorkshop?.run(meetingId, JSON.stringify(activity), id).changes === 1;
    },

    appendOutput(id: string, output: string): boolean {
      return writeOutput.run(output, id).changes === 1;
    },

    finishTurn(id: string, status: TerminalStatus, output: string, error: string | null): ChatTurn {
      return transaction(db, () => {
        const result = settleTurn.run(status, output, error, id);
        const row = requireTurn(id);
        if (result.changes === 1) touchConversation.run(now(), row.conversationId);
        return present(row);
      });
    },

    recoverInterrupted(): void {
      settleInterrupted.run('生成已中断，已保留收到的内容。');
    },

    *contextTurns(conversationId: string, provider?: { id: string; revision: number; modelId: string }):
      Iterable<{ turn: ChatTurn; attachments: StoredChatAttachment[] }> {
      requireConversation(conversationId);
      const id = provider?.id ?? null;
      const rows = selectCompleted.all(conversationId, id, id, provider?.revision ?? null,
        provider?.modelId ?? null, chatLimits.contextTurns + 1) as unknown as TurnRow[];
      if (rows.length > chatLimits.contextTurns) {
        throw new ChatStoreError(409, 'CHAT_CONTEXT_LIMIT', '对话已超过可发送的历史轮数，请新建对话。');
      }
      for (const row of rows) {
        const files = selectAttachments.all(row.id) as unknown as AttachmentRow[];
        yield {
          turn: asTurn(row, files.map(asAttachment)),
          attachments: files.map(({ name, mime, size, bytes }) => ({ name, mime, size, bytes: Buffer.from(bytes) })),
        };
      }
    },
  };
}
