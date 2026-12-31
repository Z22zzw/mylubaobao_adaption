import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { defaultPreferences, paneWidths, type AppPreferences } from '../../contracts/settings.ts';

// 只读取仍存在的偏好字段：历史上保存的历史栏宽度、旧导航栏字段在这里统一丢弃。
function withDefaults(row?: Record<string, unknown>): AppPreferences {
  const stored = typeof row?.preferences === 'string'
    ? JSON.parse(row.preferences) as Partial<AppPreferences>
    : {};
  const inspector = paneWidths.inspector;
  const sidebar = paneWidths.sidebar;
  const inspectorWidth = stored.inspectorWidth;
  const sidebarWidth = stored.sidebarWidth;
  return {
    theme: stored.theme === 'dark' ? 'dark' : 'light',
    inspectorWidth: typeof inspectorWidth === 'number' && Number.isInteger(inspectorWidth)
      && inspectorWidth >= inspector.min && inspectorWidth <= inspector.max
      ? inspectorWidth : defaultPreferences.inspectorWidth,
    sidebarWidth: typeof sidebarWidth === 'number' && Number.isInteger(sidebarWidth)
      && sidebarWidth >= sidebar.min && sidebarWidth <= sidebar.max
      ? sidebarWidth : defaultPreferences.sidebarWidth,
    sidebarCollapsed: stored.sidebarCollapsed === true,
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
