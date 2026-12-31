import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { isCanvasLayout, type CanvasLayout } from '../../../contracts/layout.ts';

export const layoutSchemeLimits = { maxCount: 12, nameLength: 24 } as const;

export class LayoutSchemeError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SavedLayoutScheme {
  id: string;
  name: string;
  /** 仅保存大屏画布布局，套用时只替换 display，手机端保持当前会议原样。 */
  layout: CanvasLayout;
  createdAt: number;
  updatedAt: number;
}

export function createLayoutSchemeStore(db: DatabaseSync, now = Date.now) {
  const migration = readFileSync(new URL('../../db/migrations/047-layout-schemes.sql', import.meta.url), 'utf8');
  db.exec(migration);

  const listRows = db.prepare(`
    SELECT id, name, layout, created_at AS createdAt, updated_at AS updatedAt
    FROM layout_schemes ORDER BY created_at ASC, rowid ASC
  `);
  const countRows = db.prepare('SELECT COUNT(*) AS count FROM layout_schemes');
  const findByName = db.prepare('SELECT id FROM layout_schemes WHERE name = ?');
  const insert = db.prepare('INSERT INTO layout_schemes (id, name, layout, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const deleteById = db.prepare('DELETE FROM layout_schemes WHERE id = ?');

  function parseLayout(raw: unknown): CanvasLayout {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!isCanvasLayout(parsed, 'display')) {
      throw new LayoutSchemeError(500, 'LAYOUT_SCHEME_CORRUPT', '已保存方案的布局数据无效。');
    }
    return parsed;
  }

  return {
    list(): SavedLayoutScheme[] {
      return (listRows.all() as Record<string, unknown>[]).map(row => ({
        id: String(row.id),
        name: String(row.name),
        layout: parseLayout(row.layout),
        createdAt: Number(row.createdAt),
        updatedAt: Number(row.updatedAt),
      }));
    },
    create(name: unknown, layout: unknown): SavedLayoutScheme {
      const clean = typeof name === 'string' ? name.trim() : '';
      if (!clean || clean.length > layoutSchemeLimits.nameLength) {
        throw new LayoutSchemeError(400, 'INVALID_REQUEST', '方案名称需为 1–' + layoutSchemeLimits.nameLength + ' 个字符。');
      }
      if (!isCanvasLayout(layout, 'display')) {
        throw new LayoutSchemeError(400, 'INVALID_REQUEST', '布局数据无效。');
      }
      if (findByName.get(clean)) {
        throw new LayoutSchemeError(409, 'LAYOUT_SCHEME_EXISTS', '已存在同名方案，请换一个名称。');
      }
      const count = Number((countRows.get() as { count: number }).count);
      if (count >= layoutSchemeLimits.maxCount) {
        throw new LayoutSchemeError(409, 'LAYOUT_SCHEME_LIMIT', '最多保存 ' + layoutSchemeLimits.maxCount + ' 个方案，请先删除不用的方案。');
      }
      const id = randomUUID();
      const at = now();
      try {
        insert.run(id, clean, JSON.stringify(layout), at, at);
      } catch (error) {
        if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
          throw new LayoutSchemeError(409, 'LAYOUT_SCHEME_EXISTS', '已存在同名方案，请换一个名称。');
        }
        throw error;
      }
      return { id, name: clean, layout, createdAt: at, updatedAt: at };
    },
    remove(id: string): void {
      const result = deleteById.run(id);
      if (Number(result.changes) === 0) {
        throw new LayoutSchemeError(404, 'LAYOUT_SCHEME_NOT_FOUND', '方案不存在或已删除。');
      }
    },
  };
}
