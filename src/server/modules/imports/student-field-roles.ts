import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export type StudentFieldRole = 'name' | 'class';
export type StudentFieldRoles = { name: string; class: string };

const defaults: StudentFieldRoles = { name: '姓名', class: '班级' };

/**
 * 学生名单的「姓名/班级」字段角色映射。
 * 用户改的是显示表头，真实字段 key 不变；这里把角色指到用户最终指定的列，
 * 让名单提取、作业档案等下游按角色取值，不再写死「姓名」「班级」。
 * 角色列取不到时回退旧字段，兼容历史数据与新导入的混合名单。
 */
export function createFieldRoleResolver(db: DatabaseSync) {
  const migration = readFileSync(new URL('../../db/migrations/023-student-field-roles.sql', import.meta.url), 'utf8');
  db.exec(migration);
  const read = db.prepare('SELECT role, column_name FROM student_field_roles');

  function roles(): StudentFieldRoles {
    const result: StudentFieldRoles = { ...defaults };
    for (const row of read.all()) {
      if (row.role === 'name' || row.role === 'class') result[row.role] = row.column_name as string;
    }
    return result;
  }

  return { roles };
}

export function readFieldValue(values: Record<string, unknown>, role: StudentFieldRole, active: StudentFieldRoles): string {
  const candidates = [active[role], defaults[role]];
  for (const key of candidates) {
    const value = values[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}
