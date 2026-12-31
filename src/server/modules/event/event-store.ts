import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { eventTextLimits, type EventAutoReflectionNotice, type EventComment, type EventQuestionCluster,
  type EventReflection, type EventReflectionContent, type EventScreenArea, type EventScreenState,
  type EventSegment, type EventSegmentStatus, type EventState } from '../../../contracts/event.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class EventError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = code === 'NOT_FOUND' ? 404 : statusCode;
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

function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string') throw new EventError(400, 'INVALID_REQUEST', `请输入有效的${label}。`);
  const clean = value.trim();
  if (!clean || Array.from(clean).length > max) {
    throw new EventError(400, 'INVALID_REQUEST', `${label}需为 1–${max} 个字符。`);
  }
  return clean;
}

function id(value: unknown, label: string): string {
  if (typeof value !== 'string' || !uuid.test(value)) {
    throw new EventError(400, 'INVALID_REQUEST', `${label}无效。`);
  }
  return value;
}

function optionalId(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : id(value, label);
}

function rowToSegment(row: Record<string, SQLOutputValue>): EventSegment {
  return {
    id: row.id as string, meetingId: row.meeting_id as string, title: row.title as string,
    speaker: (row.speaker as string) ?? '', sortOrder: row.sort_order as number,
    status: row.status as EventSegmentStatus,
    startedAt: (row.started_at as number | null) ?? null,
    endedAt: (row.ended_at as number | null) ?? null,
  };
}

function rowToReflection(row: Record<string, SQLOutputValue>): EventReflection {
  return {
    id: row.id as string, meetingId: row.meeting_id as string,
    segmentId: (row.segment_id as string | null) ?? null,
    kind: row.kind as EventReflection['kind'],
    status: row.status as EventReflection['status'],
    content: JSON.parse(row.content_json as string) as EventReflectionContent,
    source: JSON.parse(row.source_json as string) as EventReflection['source'],
    revision: row.revision as number, createdAt: row.created_at as number,
    confirmedAt: (row.confirmed_at as number | null) ?? null,
  };
}

function rowToScreen(row: Record<string, SQLOutputValue>): EventScreenState {
  return {
    meetingId: row.meeting_id as string,
    activeSegmentId: (row.active_segment_id as string | null) ?? null,
    area: row.area as EventScreenArea,
    featuredQuestionId: (row.featured_question_id as string | null) ?? null,
    featuredReflectionId: (row.featured_reflection_id as string | null) ?? null,
    showCaptions: row.show_captions === 1,
    autoReflection: row.auto_reflection !== 0,
    revision: row.revision as number,
    updatedAt: row.updated_at as number,
  };
}

/** SQLite 不支持 ADD COLUMN IF NOT EXISTS；老库按 PRAGMA 幂等补列（同 012 约定）。 */
function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some(entry => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function rowToCluster(row: Record<string, SQLOutputValue>): EventQuestionCluster {
  return {
    id: row.id as string, meetingId: row.meeting_id as string,
    segmentId: (row.segment_id as string | null) ?? null,
    title: row.title as string, summary: row.summary as string,
    questionIds: JSON.parse(row.question_ids_json as string) as string[],
    participantCount: row.participant_count as number,
    revision: row.revision as number, updatedAt: row.updated_at as number,
  };
}

function rowToComment(row: Record<string, SQLOutputValue>): EventComment {
  return {
    id: row.id as string, meetingId: row.meeting_id as string,
    targetId: row.target_id as string, authorName: row.author_name as string,
    text: row.text as string, createdAt: row.created_at as number,
  };
}

export function createEventStore(db: DatabaseSync, now = Date.now) {
  db.exec(readFileSync(new URL('../../db/migrations/027-event-mode.sql', import.meta.url), 'utf8'));
  ensureColumn(db, 'event_comments', 'client_message_id', 'TEXT');
  ensureColumn(db, 'event_screen_state', 'auto_reflection', 'INTEGER NOT NULL DEFAULT 1');
  db.exec(readFileSync(new URL('../../db/migrations/028-event-participant.sql', import.meta.url), 'utf8'));

  const autoReflectionNotices = new Map<string, EventAutoReflectionNotice>();
  const readScreen = db.prepare('SELECT * FROM event_screen_state WHERE meeting_id = ?');
  const ensureScreen = db.prepare(`
    INSERT OR IGNORE INTO event_screen_state (meeting_id, revision, updated_at) VALUES (?, 1, ?)
  `);
  const bumpScreen = db.prepare(`
    INSERT INTO event_screen_state (meeting_id, revision, updated_at) VALUES (?, 1, ?)
    ON CONFLICT(meeting_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
  `);
  const listSegments = db.prepare('SELECT * FROM event_segments WHERE meeting_id = ? ORDER BY sort_order, rowid');
  const listReflections = db.prepare('SELECT * FROM event_reflections WHERE meeting_id = ? ORDER BY created_at DESC, rowid DESC');
  const listClusters = db.prepare('SELECT * FROM event_question_clusters WHERE meeting_id = ? ORDER BY participant_count DESC, updated_at DESC');
  const listComments = db.prepare('SELECT * FROM event_comments WHERE meeting_id = ? AND hidden = 0 ORDER BY created_at ASC');

  function screen(meetingId: string): EventScreenState {
    const row = readScreen.get(meetingId) as Record<string, SQLOutputValue> | undefined;
    if (row) return rowToScreen(row);
    ensureScreen.run(meetingId, now());
    return rowToScreen(readScreen.get(meetingId) as Record<string, SQLOutputValue>);
  }

  function bump(meetingId: string) {
    bumpScreen.run(meetingId, now());
  }

  function state(meetingId: string): EventState {
    const current = screen(meetingId);
    const notice = autoReflectionNotices.get(meetingId);
    return {
      screen: current,
      segments: (listSegments.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToSegment),
      reflections: (listReflections.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToReflection),
      clusters: (listClusters.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToCluster),
      comments: (listComments.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToComment),
      revision: current.revision,
      ...(notice ? { autoReflectionNotice: notice } : {}),
    };
  }

  function setAutoReflectionNotice(meetingId: string, notice: EventAutoReflectionNotice | null) {
    if (notice) autoReflectionNotices.set(meetingId, notice);
    else autoReflectionNotices.delete(meetingId);
  }

  function addSegment(meetingId: string, input: { title?: unknown; speaker?: unknown }) {
    const title = text(input.title, eventTextLimits.segmentTitle, '环节名称');
    const speaker = typeof input.speaker === 'string' ? input.speaker.trim().slice(0, 60) : '';
    return transaction(db, () => {
      const last = db.prepare('SELECT MAX(sort_order) AS maxOrder FROM event_segments WHERE meeting_id = ?')
        .get(meetingId) as { maxOrder: number | null };
      const sortOrder = (last.maxOrder ?? -1) + 1;
      const segment: EventSegment = {
        id: randomUUID(), meetingId, title, speaker, sortOrder, status: 'upcoming', startedAt: null, endedAt: null,
      };
      db.prepare(`INSERT INTO event_segments (id, meeting_id, title, speaker, sort_order, status) VALUES (?, ?, ?, ?, ?, 'upcoming')`)
        .run(segment.id, meetingId, title, speaker, sortOrder);
      bump(meetingId);
      return segment;
    });
  }

  function updateSegment(meetingId: string, segmentId: string, input: { title?: unknown; speaker?: unknown }) {
    id(segmentId, '环节编号');
    return transaction(db, () => {
      const existing = db.prepare('SELECT * FROM event_segments WHERE id = ? AND meeting_id = ?')
        .get(segmentId, meetingId) as Record<string, SQLOutputValue> | undefined;
      if (!existing) throw new EventError(404, 'NOT_FOUND', '找不到该环节。');
      const title = input.title === undefined ? existing.title as string : text(input.title, eventTextLimits.segmentTitle, '环节名称');
      const speaker = input.speaker === undefined ? existing.speaker as string
        : (typeof input.speaker === 'string' ? input.speaker.trim().slice(0, 60) : '');
      db.prepare('UPDATE event_segments SET title = ?, speaker = ? WHERE id = ?').run(title, speaker, segmentId);
      bump(meetingId);
      return rowToSegment(db.prepare('SELECT * FROM event_segments WHERE id = ?').get(segmentId) as Record<string, SQLOutputValue>);
    });
  }

  /** 切换环节：目标为 active，按排序此前为 done、此后为 upcoming；同一时刻只有一个 active。 */
  function activateSegment(meetingId: string, segmentId: string) {
    id(segmentId, '环节编号');
    return transaction(db, () => {
      const rows = listSegments.all(meetingId) as Record<string, SQLOutputValue>[];
      const target = rows.find(row => row.id === segmentId);
      if (!target) throw new EventError(404, 'NOT_FOUND', '找不到该环节。');
      const at = now();
      const update = db.prepare('UPDATE event_segments SET status = ?, started_at = ?, ended_at = ? WHERE id = ?');
      for (const row of rows) {
        if (row.id === segmentId) {
          update.run('active', (row.started_at as number | null) ?? at, null, row.id);
        } else {
          const before = (row.sort_order as number) < (target.sort_order as number);
          const status: EventSegmentStatus = before ? 'done' : 'upcoming';
          const endedAt = before ? ((row.ended_at as number | null) ?? at) : null;
          update.run(status, row.started_at ?? null, endedAt, row.id);
        }
      }
      db.prepare(`INSERT INTO event_screen_state (meeting_id, active_segment_id, revision, updated_at) VALUES (?, ?, 1, ?)
        ON CONFLICT(meeting_id) DO UPDATE SET active_segment_id = excluded.active_segment_id,
          revision = revision + 1, updated_at = excluded.updated_at`).run(meetingId, segmentId, at);
      return state(meetingId);
    });
  }

  function finishActiveSegment(meetingId: string) {
    return transaction(db, () => {
      const at = now();
      db.prepare("UPDATE event_segments SET status = 'done', ended_at = ? WHERE meeting_id = ? AND status = 'active'").run(at, meetingId);
      db.prepare('UPDATE event_screen_state SET active_segment_id = NULL WHERE meeting_id = ?').run(meetingId);
      bump(meetingId);
      return state(meetingId);
    });
  }

  function setScreen(meetingId: string, patch: {
    area?: unknown; featuredQuestionId?: unknown; featuredReflectionId?: unknown;
    showCaptions?: unknown; autoReflection?: unknown;
  }) {
    const current = screen(meetingId);
    const area: EventScreenArea = patch.area === undefined ? current.area : (() => {
      if (patch.area !== 'interaction' && patch.area !== 'summary' && patch.area !== 'both') {
        throw new EventError(400, 'INVALID_REQUEST', '大屏区域无效。');
      }
      return patch.area;
    })();
    const featuredQuestionId = patch.featuredQuestionId === undefined
      ? current.featuredQuestionId : optionalId(patch.featuredQuestionId, '精选问题编号');
    const featuredReflectionId = patch.featuredReflectionId === undefined
      ? current.featuredReflectionId : optionalId(patch.featuredReflectionId, '共学感悟编号');
    if (patch.showCaptions !== undefined && typeof patch.showCaptions !== 'boolean') {
      throw new EventError(400, 'INVALID_REQUEST', '字幕显示开关无效。');
    }
    if (patch.autoReflection !== undefined && typeof patch.autoReflection !== 'boolean') {
      throw new EventError(400, 'INVALID_REQUEST', '自动生成开关无效。');
    }
    const showCaptions = patch.showCaptions === undefined ? current.showCaptions : patch.showCaptions;
    const autoReflection = patch.autoReflection === undefined ? current.autoReflection : patch.autoReflection;
    return transaction(db, () => {
      db.prepare(`UPDATE event_screen_state SET area = ?, featured_question_id = ?, featured_reflection_id = ?,
        show_captions = ?, auto_reflection = ? WHERE meeting_id = ?`)
        .run(area, featuredQuestionId, featuredReflectionId, showCaptions ? 1 : 0, autoReflection ? 1 : 0, meetingId);
      bump(meetingId);
      return screen(meetingId);
    });
  }

  function createReflection(meetingId: string, input: {
    segmentId?: string | null; kind?: 'segment' | 'day'; content: EventReflectionContent;
    source: EventReflection['source'];
  }) {
    const kind = input.kind ?? 'segment';
    const content = input.content;
    for (const key of ['insight', 'mindset', 'practice', 'nextSteps'] as const) {
      text(content[key], eventTextLimits.reflectionField, key);
    }
    if (!Array.isArray(content.facts)) throw new EventError(400, 'INVALID_REQUEST', '事实依据格式无效。');
    return transaction(db, () => {
      const id = randomUUID();
      const at = now();
      db.prepare(`INSERT INTO event_reflections (id, meeting_id, segment_id, kind, status, content_json, source_json, revision, created_at)
        VALUES (?, ?, ?, ?, 'draft', ?, ?, 1, ?)`).run(id, meetingId, input.segmentId ?? null, kind,
          JSON.stringify(content), JSON.stringify(input.source), at);
      bump(meetingId);
      return rowToReflection(db.prepare('SELECT * FROM event_reflections WHERE id = ?').get(id) as Record<string, SQLOutputValue>);
    });
  }

  function confirmReflection(meetingId: string, reflectionId: string, publish = false) {
    id(reflectionId, '感悟编号');
    return transaction(db, () => {
      const existing = db.prepare('SELECT * FROM event_reflections WHERE id = ? AND meeting_id = ?')
        .get(reflectionId, meetingId) as Record<string, SQLOutputValue> | undefined;
      if (!existing) throw new EventError(404, 'NOT_FOUND', '找不到该共学感悟。');
      const at = now();
      const status = publish ? 'published' : 'confirmed';
      db.prepare(`UPDATE event_reflections SET status = ?, confirmed_at = COALESCE(confirmed_at, ?),
        revision = revision + 1 WHERE id = ?`).run(status, at, reflectionId);
      if (publish) {
        db.prepare(`UPDATE event_screen_state SET featured_reflection_id = ? WHERE meeting_id = ?`).run(reflectionId, meetingId);
      }
      bump(meetingId);
      return rowToReflection(db.prepare('SELECT * FROM event_reflections WHERE id = ?').get(reflectionId) as Record<string, SQLOutputValue>);
    });
  }

  function addComment(meetingId: string, input: {
    targetId?: unknown; text?: unknown; authorName?: unknown; clientMessageId?: unknown;
  }) {
    const targetId = id(input.targetId, '目标编号');
    const content = text(input.text, eventTextLimits.commentLength, '评论内容');
    const authorName = typeof input.authorName === 'string' ? input.authorName.trim().slice(0, 24) : '';
    const clientMessageId = input.clientMessageId === undefined || input.clientMessageId === null
      ? null : id(input.clientMessageId, '评论凭据编号');
    return transaction(db, () => {
      if (clientMessageId) {
        const existing = db.prepare('SELECT * FROM event_comments WHERE meeting_id = ? AND client_message_id = ?')
          .get(meetingId, clientMessageId) as Record<string, SQLOutputValue> | undefined;
        if (existing) return rowToComment(existing);
      }
      const comment: EventComment = { id: randomUUID(), meetingId, targetId, authorName, text: content, createdAt: now() };
      db.prepare(`INSERT INTO event_comments (id, meeting_id, target_id, author_name, text, created_at, client_message_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(comment.id, meetingId, targetId, authorName, content, comment.createdAt, clientMessageId);
      bump(meetingId);
      return comment;
    });
  }

  function setCommentHidden(meetingId: string, commentId: string, hidden: boolean) {
    id(commentId, '评论编号');
    return transaction(db, () => {
      const result = db.prepare('UPDATE event_comments SET hidden = ? WHERE id = ? AND meeting_id = ?')
        .run(hidden ? 1 : 0, commentId, meetingId);
      if (result.changes === 0) throw new EventError(404, 'NOT_FOUND', '找不到该评论。');
      bump(meetingId);
      return { commentId, hidden };
    });
  }

  function saveClusters(meetingId: string, clusters: Array<{
    title: string; summary: string; questionIds: string[]; participantCount: number;
  }>, segmentId: string | null = null) {
    return transaction(db, () => {
      if (segmentId) {
        db.prepare('DELETE FROM event_question_clusters WHERE meeting_id = ? AND segment_id = ?').run(meetingId, segmentId);
      } else {
        db.prepare('DELETE FROM event_question_clusters WHERE meeting_id = ? AND segment_id IS NULL').run(meetingId);
      }
      const at = now();
      const insert = db.prepare(`INSERT INTO event_question_clusters
        (id, meeting_id, segment_id, title, summary, question_ids_json, participant_count, revision, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`);
      const saved: EventQuestionCluster[] = [];
      for (const cluster of clusters) {
        if (!cluster.questionIds.length) continue;
        const item: EventQuestionCluster = {
          id: randomUUID(), meetingId, segmentId, title: cluster.title, summary: cluster.summary,
          questionIds: cluster.questionIds, participantCount: cluster.participantCount,
          revision: 1, updatedAt: at,
        };
        insert.run(item.id, meetingId, segmentId, item.title, item.summary,
          JSON.stringify(item.questionIds), item.participantCount, at);
        saved.push(item);
      }
      bump(meetingId);
      return saved;
    });
  }

  return {
    state, screen, addSegment, updateSegment, activateSegment, finishActiveSegment,
    setScreen, setAutoReflectionNotice, createReflection, confirmReflection, addComment, setCommentHidden, saveClusters,
    segments: (meetingId: string) => (listSegments.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToSegment),
    reflections: (meetingId: string) => (listReflections.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToReflection),
    clusters: (meetingId: string) => (listClusters.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToCluster),
    comments: (meetingId: string) => (listComments.all(meetingId) as Record<string, SQLOutputValue>[]).map(rowToComment),
    hasScreen: (meetingId: string) => !!readScreen.get(meetingId),
    hasReflectionForSegment: (meetingId: string, segmentId: string) => !!db
      .prepare('SELECT 1 FROM event_reflections WHERE meeting_id = ? AND segment_id = ? AND kind = ? LIMIT 1')
      .get(meetingId, segmentId, 'segment'),
  };
}
