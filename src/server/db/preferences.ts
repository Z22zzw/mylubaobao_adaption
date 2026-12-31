import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { defaultPreferences, paneWidths, type AppPreferences } from '../../contracts/settings.ts';

// 只读取仍存在的偏好字段：历史上保存的导航栏 / 历史栏宽度、折叠状态在这里统一丢弃。
function withDefaults(row?: Record<string, unknown>): AppPreferences {
  const stored = typeof row?.preferences === 'string'
    ? JSON.parse(row.preferences) as Partial<AppPreferences>
    : {};
  const { min, max } = paneWidths.inspector;
  const width = stored.inspectorWidth;
  return {
    theme: stored.theme === 'dark' ? 'dark' : 'light',
    inspectorWidth: typeof width === 'number' && Number.isInteger(width) && width >= min && width <= max
      ? width : defaultPreferences.inspectorWidth,
  };
}

export function openPreferences(databasePath: string) {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    db.exec(readFileSync(new URL('./migrations/001-core.sql', import.meta.url), 'utf8'));
    const get = db.prepare('SELECT preferences FROM app_preferences WHERE id = 1');
    const patch = db.prepare(`
      INSERT INTO app_preferences (id, preferences) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET preferences = json_patch(preferences, excluded.preferences)
      RETURNING preferences
    `);

    return {
      get: () => withDefaults(get.get()),
      patch: (changes: Partial<AppPreferences>) => withDefaults(patch.get(JSON.stringify(changes))),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
