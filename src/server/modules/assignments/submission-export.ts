/**
 * 档案库提交记录 Excel 工作簿构建：把真实提交行转成工作表。
 * 一行一条提交记录；表头契约见 contracts/submission-export.ts。
 */
import {
  assignmentExportColumns, learnerExportColumns,
  type AssignmentExportRow, type LearnerExportRow,
} from '../../../contracts/submission-export.ts';
import { xlsxWorkbook, type SheetCell, type WorkbookSheet } from '../archives/xlsx-writer.ts';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

function time(value: number): string {
  return Number.isFinite(value) ? timeFormat.format(new Date(value)) : '';
}

function sheet(columns: readonly string[], rows: SheetCell[][]): WorkbookSheet {
  return { name: '提交记录', rows: [[...columns], ...rows] };
}

/** 课堂作业导出工作簿。 */
export function assignmentWorkbook(rows: AssignmentExportRow[]): Buffer {
  return xlsxWorkbook([sheet(assignmentExportColumns, rows.map(row => [
    row.name, row.className, row.meetingTitle, row.title, row.body, time(row.submittedAt),
  ]))]);
}

/** 学习生导出工作簿。 */
export function learnerWorkbook(rows: LearnerExportRow[]): Buffer {
  return xlsxWorkbook([sheet(learnerExportColumns, rows.map(row => [
    row.name, row.className, row.meetingTopic, row.learned, row.acquired, row.reflection, time(row.updatedAt),
  ]))]);
}

/** 生成下载文件名：前缀 + 日期，中文安全由路由的 Content-Disposition 处理。 */
export function exportFileName(prefix: string): string {
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('');
  return `${prefix}-${date}.xlsx`;
}
