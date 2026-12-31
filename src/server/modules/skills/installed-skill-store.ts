import type { DatabaseSync } from 'node:sqlite';
import { installedSkillContentBytes, workshopToolIds, type InstalledSkill, type WorkshopToolId } from '../../../contracts/installed-skills.ts';

const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const tools = new Set<string>(workshopToolIds);
const maxSkills = 16;

export type ParseSkillFrontmatter = (source: string) => unknown;
export type InstalledSkillDocument = InstalledSkill & { content: string };

type Row = Omit<InstalledSkillDocument, 'allowedTools' | 'enabled'> & { allowedTools: string; enabled: number };
const columns = 'id, description, instructions AS content, allowed_tools AS allowedTools, installed_at AS installedAt, enabled';

export class InstalledSkillError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function invalid(message: string): never {
  throw new InstalledSkillError(400, 'INVALID_SKILL_FILE', message);
}

function parseSkill(content: unknown, parse: ParseSkillFrontmatter) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > installedSkillContentBytes || content.includes('\0')) {
    invalid('请选择不超过 32 KB 的 UTF-8 SKILL.md。');
  }
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const block = normalized.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/);
  if (!block?.[2].trim()) invalid('SKILL.md 需要 YAML 文件头和技能正文。');

  let value: unknown;
  try { value = parse(block[1]); }
  catch { invalid('SKILL.md 的 YAML 文件头格式有误。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('请检查 SKILL.md 的 YAML 文件头。');

  const { name, description, 'allowed-tools': allowed } = value as Record<string, unknown>;
  if (typeof name !== 'string' || name.length > 64 || !skillName.test(name)) {
    invalid('技能名称须使用小写字母、数字和单个连字符，最多 64 个字符。');
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
    invalid('请在 description 中填写 1 至 1024 个字符的技能用途。');
  }
  if (allowed !== undefined && typeof allowed !== 'string') invalid('allowed-tools 须为以空格分隔的工具名称。');
  const names = typeof allowed === 'string' && allowed.trim() ? [...new Set(allowed.trim().split(/\s+/u))] : [];
  if (names.some(tool => !tools.has(tool))) invalid('技能声明了工作台未开放的工具，请检查 allowed-tools。');
  return { id: name, description: description.trim(), allowedTools: names as WorkshopToolId[], content: block[2].trim() };
}

function document({ enabled, allowedTools, ...row }: Row): InstalledSkillDocument {
  return {
    ...row,
    enabled: enabled === 1,
    allowedTools: JSON.parse(allowedTools) as WorkshopToolId[],
  };
}

function summary({ id, description, allowedTools, installedAt, enabled }: InstalledSkillDocument): InstalledSkill {
  return { id, description, allowedTools, installedAt, enabled };
}

export function createInstalledSkillStore(db: DatabaseSync, parse: ParseSkillFrontmatter) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS installed_agent_skills (
      id TEXT PRIMARY KEY NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT NOT NULL,
      allowed_tools TEXT NOT NULL CHECK (json_valid(allowed_tools)),
      installed_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS agent_skill_preferences (
      name TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
    ) STRICT
  `);
  const existing = db.prepare('PRAGMA table_info(installed_agent_skills)').all();
  if (!existing.some(row => row.name === 'enabled')) {
    db.exec(`
      ALTER TABLE installed_agent_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
      UPDATE installed_agent_skills SET enabled = 0
        WHERE EXISTS (SELECT 1 FROM json_each(allowed_tools) WHERE value = 'read_latest_meeting_materials');
    `);
  }
  const select = db.prepare(`SELECT ${columns} FROM installed_agent_skills WHERE id = ?`);
  const all = db.prepare(`SELECT ${columns} FROM installed_agent_skills ORDER BY installed_at, id`);
  const available = db.prepare(`SELECT ${columns} FROM installed_agent_skills WHERE enabled = 1 ORDER BY installed_at, id`);
  const insert = db.prepare(`
    INSERT INTO installed_agent_skills (id, description, instructions, allowed_tools, installed_at, enabled)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const toggle = db.prepare('UPDATE installed_agent_skills SET enabled = ? WHERE id = ?');
  const meetingQuery = db.prepare("SELECT enabled FROM agent_skill_preferences WHERE name = 'meeting-query'");
  const setMeetingQuery = db.prepare(`
    INSERT INTO agent_skill_preferences (name, enabled) VALUES ('meeting-query', ?)
    ON CONFLICT (name) DO UPDATE SET enabled = excluded.enabled
  `);
  const remove = db.prepare('DELETE FROM installed_agent_skills WHERE id = ?');
  const count = db.prepare('SELECT count(*) AS total FROM installed_agent_skills');

  function requireSkill(id: string) {
    const row = select.get(id) as Row | undefined;
    if (!row) throw new InstalledSkillError(404, 'SKILL_NOT_INSTALLED', '找不到已安装的技能。');
    return document(row);
  }

  return {
    meetingQueryEnabled: () => meetingQuery.get()?.enabled !== 0,
    setMeetingQueryEnabled(enabled: boolean) {
      setMeetingQuery.run(Number(enabled));
      return enabled;
    },
    setEnabled(id: string, enabled: boolean, allowArchiveCloud = false) {
      const skill = requireSkill(id);
      if (enabled && skill.allowedTools.includes('read_latest_meeting_materials') && !allowArchiveCloud) {
        throw new InstalledSkillError(409, 'ARCHIVE_CLOUD_CONSENT_REQUIRED', '开启前请确认该技能可以将课堂纪要和实录发送给当前配置的模型。');
      }
      toggle.run(Number(enabled), id);
      return summary({ ...skill, enabled });
    },
    list: () => (all.all() as unknown as Row[]).map(row => summary(document(row))),
    forHarness: () => (available.all() as unknown as Row[]).map(document),
    read(id: string) {
      const row = select.get(id) as Row | undefined;
      return row ? document(row) : undefined;
    },
    install(content: unknown) {
      const skill = parseSkill(content, parse);
      if (select.get(skill.id)) throw new InstalledSkillError(409, 'SKILL_ALREADY_INSTALLED', '同名技能已安装。');
      if (Number(count.get()?.total) >= maxSkills) {
        throw new InstalledSkillError(409, 'SKILL_LIMIT_REACHED', '最多可安装 16 项技能。');
      }
      const installedAt = Date.now();
      const enabled = !skill.allowedTools.includes('read_latest_meeting_materials');
      insert.run(skill.id, skill.description, skill.content, JSON.stringify(skill.allowedTools), installedAt, Number(enabled));
      return summary({ ...skill, installedAt, enabled });
    },
    remove(id: string) {
      if (id.length > 64 || !skillName.test(id) || remove.run(id).changes !== 1) {
        throw new InstalledSkillError(404, 'SKILL_NOT_INSTALLED', '找不到已安装的技能。');
      }
    },
  };
}
