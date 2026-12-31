export const studentPageSize = 30;

export const studentImportLimits = {
  fileBytes: 10 * 1024 * 1024,
  sheets: 32,
  rowsPerSheet: 5000,
  columnsPerSheet: 128,
  cells: 100_000,
  decodedBytes: 8 * 1024 * 1024,
  cellLength: 4000,
  headerLength: 120,
} as const;

export interface Student {
  id: string;
  revision: number;
  values: Record<string, string>;
  /** 该学生是否被指定为管理员（可在扫码参与端发布作业卡）。与名单数据分离，导入不会覆盖。 */
  admin?: boolean;
  source?: { fileName: string; sheetName: string; rowNumber: number };
}

export type StudentRosterView = 'current' | 'removed';

export interface StudentColumnLabel {
  column: string;
  label: string;
}

/** 姓名/班级字段角色：值是 values 里的真实字段 key，不是显示表头。 */
export interface StudentFieldRoles {
  name: string;
  class: string;
}

export interface StudentPage {
  columns: string[];
  columnLabels?: Record<string, string>;
  fieldRoles: StudentFieldRoles;
  students: Student[];
  total: number;
  page: number;
  pageSize: number;
  rosterVersion: number;
}

export interface StudentRosterClearResult {
  removed: number;
}

export interface StudentImportSheet {
  id: string;
  name: string;
  kind?: 'image';
  columns: { id: string; label: string }[];
  rows: { number: number; values: string[] }[];
}

export interface StudentImportPreview {
  id: string;
  fileName: string;
  sheets: StudentImportSheet[];
}

export interface StudentImportSelection {
  sheetId: string;
  columnIds: string[];
  rowNumbers: number[];
  image?: StudentImportImageEdits;
}

export interface StudentImportImageEdits {
  headerRowNumber: number;
  columnLabels: { columnId: string; label: string }[];
  cellEdits: { rowNumber: number; columnId: string; value: string }[];
}

export interface StudentImportResult {
  inserted: number;
  failures: { rowNumber: number; message: string }[];
  /** 与现有名单同名同班（按姓名+班级规范化身份键）而被跳过的行；不阻断其它行导入。 */
  duplicates: { rowNumber: number; message: string }[];
}
