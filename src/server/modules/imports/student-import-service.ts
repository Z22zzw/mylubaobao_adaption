import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { avatarForStudentId } from '../../../contracts/avatars.ts';
import type { ParticipantStudentOption, ParticipantStudentProfile } from '../../../contracts/interaction.ts';
import {
  studentImportLimits, studentPageSize, type Student, type StudentColumnLabel, type StudentFieldRoles,
  type StudentImportImageEdits, type StudentImportPreview, type StudentImportResult, type StudentImportSelection,
  type StudentImportSheet, type StudentPage, type StudentRosterClearResult, type StudentRosterView,
} from '../../../contracts/students.ts';
import { createFieldRoleResolver, readFieldValue } from './student-field-roles.ts';
import { groupByRosterIdentity, identityKeyOrNull } from './student-identity.ts';

const previewLifetimeMs = 24 * 60 * 60 * 1000;
type StudentValues = Student['values'];
type Row = Record<string, unknown>;

export class StudentStoreError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly current?: Student;

  constructor(statusCode: number, code: string, message: string, current?: Student) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.current = current;
  }
}

function transaction<T>(db: DatabaseSync, work: () => T, write = true): T {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function studentFromRow(row: Row): Student {
  return {
    id: row.id as string,
    revision: row.revision as number,
    values: JSON.parse(row.values_json as string) as StudentValues,
    ...(typeof row.source === 'string' ? { source: JSON.parse(row.source) as Student['source'] } : {}),
  };
}

function missingImport(): never {
  throw new StudentStoreError(404, 'NOT_FOUND', '导入预览已过期、已取消或已提交，请重新选择表格。');
}

function alreadyCommitted(): never {
  throw new StudentStoreError(409, 'IMPORT_ALREADY_COMMITTED', '这次导入已提交，无法再修改或取消。');
}

function invalidSelection(message = '选中的工作表、行或列不在当前预览中，请重新选择。'): never {
  throw new StudentStoreError(400, 'INVALID_SELECTION', message);
}

function prepareImageEdits(image: StudentImportImageEdits, columnIds: Set<string>, rowNumbers: Set<number>) {
  const { headerRowNumber, columnLabels, cellEdits } = image;
  if (!Number.isSafeInteger(headerRowNumber) || headerRowNumber < 1 || [...rowNumbers].some(row => row <= headerRowNumber)) {
    invalidSelection('请选择表头，并只导入表头之后的行。');
  }
  if (columnLabels.length !== columnIds.size) invalidSelection('请为每个选中列填写一个列名。');
  const labels = new Map<string, string>();
  const usedLabels = new Set<string>();
  for (const { columnId, label } of columnLabels) {
    const name = label.trim();
    if (!columnIds.has(columnId) || labels.has(columnId) || !name || name.length > studentImportLimits.headerLength || usedLabels.has(name)) {
      invalidSelection('选中列的列名须非空、互不重复且在长度限制内。');
    }
    labels.set(columnId, name);
    usedLabels.add(name);
  }

  if (cellEdits.length > Math.min(studentImportLimits.cells, columnIds.size * rowNumbers.size)) {
    invalidSelection('校正的单元格数量超过选中范围。');
  }
  const edits = new Map<number, Map<string, string>>();
  let editedBytes = 0;
  for (const { rowNumber, columnId, value } of cellEdits) {
    const row = edits.get(rowNumber) ?? new Map<string, string>();
    if (!rowNumbers.has(rowNumber) || !columnIds.has(columnId) || row.has(columnId)) {
      invalidSelection('只能对选中行列内的单元格提交一次校正。');
    }
    editedBytes += Buffer.byteLength(value);
    if (value.length > studentImportLimits.cellLength || editedBytes > studentImportLimits.decodedBytes) {
      invalidSelection('校正内容超出单元格或总长度限制。');
    }
    row.set(columnId, value);
    edits.set(rowNumber, row);
  }

  const fingerprint = [
    headerRowNumber,
    [...labels.keys()].sort().map(columnId => [columnId, labels.get(columnId)]),
    [...edits.entries()].sort(([left], [right]) => left - right).map(([rowNumber, row]) => [
      rowNumber, [...row.keys()].sort().map(columnId => [columnId, row.get(columnId)]),
    ]),
  ];
  return { headerRowNumber, labels, edits, fingerprint };
}

function isStudentValues(value: unknown): value is StudentValues {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.length <= studentImportLimits.columnsPerSheet &&
    fields.every(([label, text]) => label.trim().length > 0 && label.length <= studentImportLimits.headerLength &&
      typeof text === 'string' && text.length <= studentImportLimits.cellLength);
}

function hasContent(values: StudentValues) {
  return Object.values(values).some(value => value.trim().length > 0);
}

export function createStudentStore(db: DatabaseSync, now = Date.now) {
  const migration = readFileSync(new URL('../../db/migrations/004-students.sql', import.meta.url), 'utf8');
  const rosterMigration = readFileSync(new URL('../../db/migrations/016-student-roster-removals.sql', import.meta.url), 'utf8');
  const columnLabelsMigration = readFileSync(new URL('../../db/migrations/017-student-column-labels.sql', import.meta.url), 'utf8');
  const columnRemovalsMigration = readFileSync(new URL('../../db/migrations/018-student-column-removals.sql', import.meta.url), 'utf8');
  const adminsMigration = readFileSync(new URL('../../db/migrations/024-student-admins.sql', import.meta.url), 'utf8');
  transaction(db, () => {
    db.exec(migration);
    db.exec(rosterMigration);
    db.exec(columnLabelsMigration);
    db.exec(columnRemovalsMigration);
    db.exec(adminsMigration);
  });
  const fieldRoles = createFieldRoleResolver(db);

  const addColumn = db.prepare('INSERT INTO student_columns (name) VALUES (?) ON CONFLICT(name) DO NOTHING');
  // Lay out each view by the first occurrence of its actual fields, in saved order within a row.
  const columns = db.prepare(`
    WITH first_use AS (
      SELECT field.key AS name, MIN(s.ordinal) AS ordinal
      FROM students s
      LEFT JOIN student_roster_removals roster ON roster.student_id = s.id
      CROSS JOIN json_each(s.values_json) field
      WHERE (roster.student_id IS NOT NULL) = ?
      GROUP BY field.key
    )
    SELECT first_use.name, labels.label
    FROM first_use
    JOIN students s ON s.ordinal = first_use.ordinal
    JOIN json_each(s.values_json) field ON field.key = first_use.name
    LEFT JOIN student_column_labels labels ON labels.column_name = first_use.name
    LEFT JOIN student_column_removals removed ON removed.column_name = first_use.name
    WHERE ? OR removed.column_name IS NULL
    ORDER BY first_use.ordinal, field.id
  `);
  const labelForColumn = db.prepare(`
    SELECT COALESCE(l.label, c.name) AS label
    FROM student_columns c LEFT JOIN student_column_labels l ON l.column_name = c.name
    WHERE c.name = ?
  `);
  const columnForLabel = db.prepare('SELECT column_name FROM student_column_labels WHERE label = ?');
  // 只认仍在名单里的列：已移出的列不再占用表头名，避免改名时报"已被占用"。
  // 活动列的原始列名仍受保护；只有已移出的列不再占用自己的原始名。
  const activeColumnByName = db.prepare(`
    SELECT c.name FROM student_columns c
    LEFT JOIN student_column_removals r ON r.column_name = c.name
    WHERE r.column_name IS NULL AND c.name = ?
  `);
  const saveColumnLabel = db.prepare(`
    INSERT INTO student_column_labels (column_name, label) VALUES (?, ?)
    ON CONFLICT(column_name) DO UPDATE SET label = excluded.label
  `);
  const resetColumnLabel = db.prepare('DELETE FROM student_column_labels WHERE column_name = ?');
  const isColumnRemoved = db.prepare('SELECT 1 FROM student_column_removals WHERE column_name = ?');
  const markColumnRemoved = db.prepare('INSERT INTO student_column_removals (column_name) VALUES (?)');
  const restoreColumn = db.prepare('DELETE FROM student_column_removals WHERE column_name = ?');
  const activeCount = db.prepare('SELECT COUNT(*) AS total FROM active_students');
  const activeRows = db.prepare('SELECT id, revision, values_json, source FROM active_students ORDER BY ordinal DESC LIMIT ? OFFSET ?');
  const removedCount = db.prepare('SELECT COUNT(*) AS total FROM student_roster_removals');
  const removedRows = db.prepare(`
    SELECT s.id, s.revision, s.values_json, s.source
    FROM students s JOIN student_roster_removals r ON r.student_id = s.id
    ORDER BY s.ordinal DESC LIMIT ? OFFSET ?
  `);
  // Students and removal markers are retained, so every roster membership change advances this version.
  const readRosterVersion = db.prepare(`
    SELECT COALESCE((SELECT MAX(ordinal) FROM students), 0) +
      (SELECT COUNT(*) FROM student_roster_removals) AS version
  `);
  const getStudent = db.prepare('SELECT id, revision, values_json, source FROM students WHERE id = ?');
  const isRemoved = db.prepare('SELECT 1 FROM student_roster_removals WHERE student_id = ?');
  const isAdmin = db.prepare('SELECT 1 FROM student_admins WHERE student_id = ?');
  const adminIds = db.prepare('SELECT student_id FROM student_admins');
  const markAdmin = db.prepare('INSERT INTO student_admins (student_id) VALUES (?) ON CONFLICT(student_id) DO NOTHING');
  const clearAdmin = db.prepare('DELETE FROM student_admins WHERE student_id = ?');
  const removeStudentRow = db.prepare('INSERT INTO student_roster_removals (student_id) VALUES (?)');
  const removeActiveRows = db.prepare('INSERT INTO student_roster_removals (student_id) SELECT id FROM active_students');
  const participantRoster = db.prepare(`
    SELECT s.id, s.revision, s.values_json, s.ordinal,
      CASE WHEN a.student_id IS NULL THEN 0 ELSE 1 END AS is_admin
    FROM active_students s LEFT JOIN student_admins a ON a.student_id = s.id
    ORDER BY s.ordinal
  `);
  const getRequest = db.prepare('SELECT id, revision, values_json, source, request_fingerprint FROM students WHERE request_id = ?');
  const insertStudent = db.prepare(`
    INSERT INTO students (id, revision, values_json, source, request_id, request_fingerprint) VALUES (?, 1, ?, ?, ?, ?)
  `);
  const updateStudent = db.prepare('UPDATE students SET revision = ?, values_json = json_patch(values_json, ?) WHERE id = ?');

  const expireImports = db.prepare('DELETE FROM student_imports WHERE result IS NULL AND created_at <= ?');
  const insertImport = db.prepare('INSERT INTO student_imports (id, file_name, created_at, sheets) VALUES (?, ?, ?, ?)');
  const getImport = db.prepare('SELECT file_name, sheets FROM student_imports WHERE id = ? AND created_at > ? AND sheets IS NOT NULL');
  const getImportForCommit = db.prepare(`
    SELECT file_name, sheets, commit_fingerprint, result FROM student_imports WHERE id = ? AND (result IS NOT NULL OR created_at > ?)
  `);
  const cancelImport = db.prepare('DELETE FROM student_imports WHERE id = ? AND result IS NULL');
  const getCommitted = db.prepare('SELECT 1 FROM student_imports WHERE id = ? AND result IS NOT NULL');
  const completeImport = db.prepare(`
    UPDATE student_imports SET sheets = NULL, file_name = NULL, commit_fingerprint = ?, result = ? WHERE id = ?
  `);

  function saveStudent(values: StudentValues, { source, request, fieldOrder }: {
    source?: Student['source']; request?: { id: string; fingerprint: string }; fieldOrder?: string[];
  }): Student {
    const id = randomUUID();
    insertStudent.run(id, JSON.stringify(values, fieldOrder), source ? JSON.stringify(source) : null,
      request?.id ?? null, request?.fingerprint ?? null);
    return { id, revision: 1, values, ...(source ? { source } : {}) };
  }

  function rejectDuplicateLabel(): never {
    throw new StudentStoreError(409, 'COLUMN_LABEL_CONFLICT', '这个表头已被其他列使用，请换一个名称。');
  }

  function rejectRemovedColumn(): never {
    throw new StudentStoreError(409, 'COLUMN_REMOVED', '这列已从当前名单移除，请刷新学生档案后再操作。');
  }

  function requireColumnLabel(column: string, expectedLabel: string): string {
    const current = labelForColumn.get(column)?.label;
    if (typeof current !== 'string') throw new StudentStoreError(404, 'COLUMN_NOT_FOUND', '找不到这一列，请刷新学生档案。');
    if (current !== expectedLabel) {
      throw new StudentStoreError(409, 'COLUMN_LABEL_STALE', '这个表头已被修改，请刷新学生档案后再操作。');
    }
    return current;
  }

  function registerColumns(names: string[], source: 'manual' | 'import') {
    for (const name of names) {
      if (columnForLabel.get(name)) rejectDuplicateLabel();
      if (source === 'import') restoreColumn.run(name);
      else if (isColumnRemoved.get(name)) rejectRemovedColumn();
      addColumn.run(name);
    }
  }

  function rosterVersion() {
    return readRosterVersion.get()?.version as number;
  }

  type RosterEntry = {
    id: string; revision: number; ordinal: number; admin: boolean; name: string; className: string;
  };

  /** 当前在册学生的解析结果（姓名/班级按字段角色读取），供去重投影与判重共用。 */
  function activeRosterEntries(): RosterEntry[] {
    const active = fieldRoles.roles();
    return (participantRoster.all() as Array<{
      id: string; revision: number; values_json: string; ordinal: number; is_admin: number;
    }>).map(row => {
      const values = JSON.parse(row.values_json) as Record<string, unknown>;
      return {
        id: row.id, revision: row.revision, ordinal: row.ordinal, admin: !!row.is_admin,
        name: readFieldValue(values, 'name', active), className: readFieldValue(values, 'class', active),
      };
    });
  }

  /**
   * 读时投影：按身份键（规范化姓名 + 班级）去重，不删除历史数据。
   * 旧 id（被合并的非代表行）也能通过 byId 映射到同组代表，避免既有绑定变 404。
   */
  function participantProjection(): { options: ParticipantStudentOption[]; byId: Map<string, ParticipantStudentOption> } {
    const groups = groupByRosterIdentity(activeRosterEntries(), entry => entry);
    const options: ParticipantStudentOption[] = [];
    const byId = new Map<string, ParticipantStudentOption>();
    for (const group of groups) {
      const rep = group.representative;
      const option: ParticipantStudentOption = {
        id: rep.id, name: rep.name, className: rep.className, avatar: avatarForStudentId(rep.id),
        ...(rep.admin ? { admin: true } : {}),
      };
      options.push(option);
      for (const member of group.members) byId.set(member.id, option);
    }
    return { options, byId };
  }

  function duplicateStudentMessage(name: string, className: string) {
    const who = className ? `${name}（${className}）` : name;
    return `名单中已有同名同班的学生「${who}」，未重复添加。`;
  }

  function rejectDuplicateStudent(name: string, className: string): never {
    throw new StudentStoreError(409, 'STUDENT_DUPLICATE', duplicateStudentMessage(name, className));
  }

  return {
    readParticipantProfile(id: string): ParticipantStudentProfile | null {
      const option = participantProjection().byId.get(id);
      return option ? { name: option.name, className: option.className, avatar: option.avatar } : null;
    },

    participantRoster(): ParticipantStudentOption[] {
      return participantProjection().options;
    },

    /** 既有学生 id 解析到去重后的代表；被移出名单或不存在时返回 null。 */
    resolveParticipantStudent(id: string): ParticipantStudentOption | null {
      return participantProjection().byId.get(id) ?? null;
    },

    /** 该学生是否被指定为管理员；已移出名单或不存在均返回 false。 */
    isAdmin(studentId: string): boolean {
      if (isRemoved.get(studentId)) return false;
      return !!isAdmin.get(studentId);
    },

    /** 设置/取消学生管理员标记，返回操作后的管理员 id 列表快照。 */
    setAdmin(studentId: string, admin: boolean): { studentId: string; admin: boolean } {
      return transaction(db, () => {
        const row = getStudent.get(studentId);
        if (!row) throw new StudentStoreError(404, 'NOT_FOUND', '找不到这位学生的档案。');
        if (isRemoved.get(studentId)) throw new StudentStoreError(409, 'STUDENT_REMOVED', '该学生已移出当前名单。');
        if (admin) markAdmin.run(studentId);
        else clearAdmin.run(studentId);
        return { studentId, admin };
      });
    },

    fieldRoles: (): StudentFieldRoles => fieldRoles.roles(),

    setFieldRoles(roles: StudentFieldRoles): StudentFieldRoles {
      return transaction(db, () => {
        const save = db.prepare(`INSERT INTO student_field_roles (role, column_name) VALUES (?, ?)
          ON CONFLICT(role) DO UPDATE SET column_name = excluded.column_name`);
        const clearRole = db.prepare('DELETE FROM student_field_roles WHERE role = ?');
        for (const [role, column] of Object.entries(roles) as [keyof StudentFieldRoles, string][]) {
          // 空值表示「不指定」：删掉该角色，让读取回退到默认字段。
          // 名单可能只有姓名列而无班级列，不应因班级列缺失而卡住姓名识别。
          if (!column) {
            clearRole.run(role);
            continue;
          }
          if (isColumnRemoved.get(column)) rejectRemovedColumn();
          if (!labelForColumn.get(column)) throw new StudentStoreError(400, 'INVALID_REQUEST', '所选字段不在当前名单中。');
          save.run(role, column);
        }
        return fieldRoles.roles();
      });
    },

    list(page: number, view: StudentRosterView = 'current'): StudentPage {
      const archive = view === 'removed' ? 1 : 0;
      const count = archive ? removedCount : activeCount;
      const rows = archive ? removedRows : activeRows;
      return transaction(db, () => {
        const visibleColumns = columns.all(archive, archive);
        const customLabels = visibleColumns.filter(row => typeof row.label === 'string');
        const columnLabels = Object.fromEntries(customLabels.map(row => [row.name as string, row.label as string]));
        const adminSet = new Set(adminIds.all().map(row => row.student_id as string));
        return {
          columns: visibleColumns.map(row => row.name as string),
          ...(customLabels.length ? { columnLabels } : {}),
          fieldRoles: fieldRoles.roles(),
          students: rows.all(studentPageSize, (page - 1) * studentPageSize).map(row => ({
            ...studentFromRow(row), ...(adminSet.has(row.id as string) ? { admin: true } : {}),
          })),
          total: count.get()?.total as number,
          page,
          pageSize: studentPageSize,
          rosterVersion: rosterVersion(),
        };
      }, false);
    },

    renameColumn(column: string, expectedLabel: string, label: string): StudentColumnLabel {
      const trimmed = label.trim();
      if (!trimmed || trimmed.length > studentImportLimits.headerLength) {
        throw new StudentStoreError(400, 'INVALID_REQUEST', '请输入有效的表头名称。');
      }
      const next = label === column ? column : trimmed;
      return transaction(db, () => {
        if (isColumnRemoved.get(column)) rejectRemovedColumn();
        const currentLabel = requireColumnLabel(column, expectedLabel);
        if (next !== currentLabel) {
          if (next === column) {
            resetColumnLabel.run(column);
          } else {
            if (activeColumnByName.get(next) || columnForLabel.get(next)) rejectDuplicateLabel();
            saveColumnLabel.run(column, next);
          }
        }
        return { column, label: next };
      });
    },

    removeColumn(column: string, expectedLabel: string): void {
      transaction(db, () => {
        if (isColumnRemoved.get(column)) return;
        requireColumnLabel(column, expectedLabel);
        markColumnRemoved.run(column);
      });
    },

    createStudent(requestId: string, values: unknown): Student {
      if (!isStudentValues(values) || !hasContent(values)) {
        throw new StudentStoreError(400, 'INVALID_REQUEST', '至少填写一项学生资料，并检查字段长度。');
      }
      const fields = Object.keys(values);
      const fingerprint = digest([...fields].sort().map(label => [label, values[label]]));
      return transaction(db, () => {
        const replay = getRequest.get(requestId);
        if (replay) {
          if (replay.request_fingerprint !== fingerprint) {
            throw new StudentStoreError(409, 'REQUEST_ID_REUSED', '这个请求已用于另一条记录，请重新提交。');
          }
          return studentFromRow(replay);
        }
        // A name-only entry can start a roster with no visible columns without restoring a hidden name column.
        const hiddenNameOnly = fields.length === 1 && fields[0] === '姓名' && isColumnRemoved.get('姓名') && !columns.get(0, 0);
        if (!hiddenNameOnly) registerColumns(fields, 'manual');
        const active = fieldRoles.roles();
        const name = readFieldValue(values, 'name', active);
        const className = readFieldValue(values, 'class', active);
        const key = identityKeyOrNull(name, className);
        if (key && activeRosterEntries().some(entry => identityKeyOrNull(entry.name, entry.className) === key)) {
          rejectDuplicateStudent(name, className);
        }
        return saveStudent(values, { request: { id: requestId, fingerprint } });
      });
    },

    patchStudent(id: string, expectedRevision: number, values: unknown): Student {
      if (!isStudentValues(values)) throw new StudentStoreError(400, 'INVALID_REQUEST', '请检查待保存字段的名称和长度。');
      return transaction(db, () => {
        const row = getStudent.get(id);
        if (!row) throw new StudentStoreError(404, 'NOT_FOUND', '找不到这位学生的档案。');
        if (isRemoved.get(id)) throw new StudentStoreError(409, 'STUDENT_REMOVED', '该学生已移出当前名单。');
        const student = studentFromRow(row);
        if (student.revision !== expectedRevision) {
          throw new StudentStoreError(409, 'REVISION_CONFLICT', '这份学生档案已更新，请核对最新值后再保存。', student);
        }
        registerColumns(Object.keys(values), 'manual');
        const nextValues = Object.fromEntries([...Object.entries(student.values), ...Object.entries(values)]);
        const active = fieldRoles.roles();
        const beforeKey = identityKeyOrNull(
          readFieldValue(student.values, 'name', active), readFieldValue(student.values, 'class', active));
        const nextName = readFieldValue(nextValues, 'name', active);
        const nextClass = readFieldValue(nextValues, 'class', active);
        const nextKey = identityKeyOrNull(nextName, nextClass);
        if (nextKey && nextKey !== beforeKey &&
            activeRosterEntries().some(entry => entry.id !== id && identityKeyOrNull(entry.name, entry.className) === nextKey)) {
          rejectDuplicateStudent(nextName, nextClass);
        }
        const revision = student.revision + 1;
        updateStudent.run(revision, JSON.stringify(values), id);
        return { ...student, revision, values: nextValues };
      });
    },

    removeStudent(id: string, expectedRevision: number): void {
      transaction(db, () => {
        const row = getStudent.get(id);
        if (!row) throw new StudentStoreError(404, 'NOT_FOUND', '找不到这位学生的档案。');
        if (isRemoved.get(id)) return;
        if (row.revision !== expectedRevision) {
          throw new StudentStoreError(409, 'REVISION_CONFLICT', '这份学生档案已更新，请核对后再移除。', studentFromRow(row));
        }
        removeStudentRow.run(id);
      });
    },

    clearRoster(expectedRosterVersion: number): StudentRosterClearResult {
      return transaction(db, () => {
        if (rosterVersion() !== expectedRosterVersion) {
          throw new StudentStoreError(409, 'ROSTER_CONFLICT', '学生名单已更新，请核对后再清空。');
        }
        return { removed: Number(removeActiveRows.run().changes) };
      });
    },

    stageImport(fileName: string, sheets: StudentImportSheet[]): StudentImportPreview {
      const id = randomUUID();
      transaction(db, () => {
        const createdAt = now();
        expireImports.run(createdAt - previewLifetimeMs);
        insertImport.run(id, fileName, createdAt, JSON.stringify(sheets));
      });
      return { id, fileName, sheets };
    },

    getImport(id: string): StudentImportPreview {
      const row = getImport.get(id, now() - previewLifetimeMs);
      if (!row) missingImport();
      return { id, fileName: row.file_name as string, sheets: JSON.parse(row.sheets as string) as StudentImportSheet[] };
    },

    cancelImport(id: string): void {
      transaction(db, () => {
        if (cancelImport.run(id).changes === 0 && getCommitted.get(id)) alreadyCommitted();
      });
    },

    commitImport(id: string, selection: StudentImportSelection): StudentImportResult {
      const columnIds = new Set(selection.columnIds);
      const rowNumbers = new Set(selection.rowNumbers);
      if (columnIds.size !== selection.columnIds.length || rowNumbers.size !== selection.rowNumbers.length ||
          !columnIds.size || !rowNumbers.size) invalidSelection();
      const baseSelection = [
        selection.sheetId, [...columnIds].sort(), [...rowNumbers].sort((first, second) => first - second),
      ];
      const image = selection.image && prepareImageEdits(selection.image, columnIds, rowNumbers);
      const fingerprint = digest(image ? [...baseSelection, image.fingerprint] : baseSelection);

      return transaction(db, () => {
        const staged = getImportForCommit.get(id, now() - previewLifetimeMs);
        if (!staged) missingImport();
        if (typeof staged.result === 'string') {
          if (staged.commit_fingerprint !== fingerprint) alreadyCommitted();
          return JSON.parse(staged.result) as StudentImportResult;
        }
        const sheets = JSON.parse(staged.sheets as string) as StudentImportSheet[];
        const sheet = sheets.find(candidate => candidate.id === selection.sheetId);
        if (!sheet) invalidSelection();
        if ((sheet.kind === 'image') !== Boolean(image)) {
          invalidSelection(sheet.kind === 'image' ? '请确认图片表头和选中列的列名。' : '表格文件无需提交图片校正。');
        }
        if (image && !sheet.rows.some(row => row.number === image.headerRowNumber)) {
          invalidSelection('选中的表头不在当前图片预览中，请重新选择。');
        }
        const selectedColumns = sheet.columns
          .map((column, index) => ({ ...column, index }))
          .filter(column => columnIds.has(column.id))
          .map(column => {
            const label = image?.labels.get(column.id) ?? column.label;
            const key = columnForLabel.get(label)?.column_name;
            return { ...column, key: typeof key === 'string' ? key : label };
          });
        const selectedRows = sheet.rows.filter(row => rowNumbers.has(row.number));
        if (selectedColumns.length !== columnIds.size || selectedRows.length !== rowNumbers.size) invalidSelection();
        const selectedKeys = selectedColumns.map(column => column.key);
        if (new Set(selectedKeys).size !== selectedKeys.length) {
          invalidSelection('选中的表头对应同一个学生字段，请每个字段只保留一列。');
        }

        const result: StudentImportResult = { inserted: 0, failures: [], duplicates: [] };
        const active = fieldRoles.roles();
        const seen = new Set<string>();
        for (const entry of activeRosterEntries()) {
          const key = identityKeyOrNull(entry.name, entry.className);
          if (key) seen.add(key);
        }
        for (const row of selectedRows) {
          const edits = image?.edits.get(row.number);
          const values = Object.fromEntries(selectedColumns.map(column => [
            column.key, edits?.get(column.id) ?? row.values[column.index] ?? '',
          ]));
          if (!hasContent(values)) {
            result.failures.push({ rowNumber: row.number, message: '选中的字段没有内容，未新增档案。' });
            continue;
          }
          const key = identityKeyOrNull(readFieldValue(values, 'name', active), readFieldValue(values, 'class', active));
          if (key && seen.has(key)) {
            result.duplicates.push({ rowNumber: row.number, message: '与现有名单同名同班，已跳过。' });
            continue;
          }
          if (key) seen.add(key);
          saveStudent(values, {
            source: { fileName: staged.file_name as string, sheetName: sheet.name, rowNumber: row.number },
            fieldOrder: selectedKeys,
          });
          result.inserted++;
        }
        if (result.inserted) registerColumns(selectedKeys, 'import');
        completeImport.run(fingerprint, JSON.stringify(result), id);
        return result;
      });
    },
  };
}
