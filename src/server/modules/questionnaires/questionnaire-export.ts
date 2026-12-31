/**
 * 问卷结果 Excel 工作簿：两页 ——「汇总」（每题每选项人数与占比、评分均分与分布）+「明细」（一人一行）。
 */
import { questionnaireTypeLabels, type QuestionnaireQuestion } from '../../../contracts/questionnaires.ts';
import { xlsxWorkbook, type SheetCell, type WorkbookSheet } from '../archives/xlsx-writer.ts';
import type { QuestionnaireExportTable } from './questionnaire-store.ts';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

function formatTime(value: number): string {
  return Number.isFinite(value) ? timeFormat.format(new Date(value)) : '';
}

/** 把答案值转成可读文本：单选/多选取选项文案（多选用「；」拼接），评分数字，简答原文。 */
export function formatQuestionnaireAnswer(question: QuestionnaireQuestion, value: unknown): string {
  if (value === undefined || value === null) return '';
  if (question.type === 'single') {
    const options = question.options ?? [];
    return typeof value === 'number' && value >= 0 && value < options.length ? options[value]! : '';
  }
  if (question.type === 'multi') {
    const options = question.options ?? [];
    if (!Array.isArray(value)) return '';
    return value
      .filter((item): item is number => typeof item === 'number' && item >= 0 && item < options.length)
      .map(item => options[item]!)
      .join('；');
  }
  if (question.type === 'scale') return typeof value === 'number' ? String(value) : '';
  return typeof value === 'string' ? value : '';
}

function summarySheet(table: QuestionnaireExportTable): WorkbookSheet {
  const rows: SheetCell[][] = [['题目', '题型', '选项 / 取值', '人数', '占比']];
  for (const stat of table.results.stats) {
    const label = `${stat.ordinal}. ${stat.title}`;
    if (stat.type === 'single' || stat.type === 'multi') {
      const suffix = stat.type === 'multi'
        ? `多选 · ${stat.answered} 人作答${stat.averageSelected !== undefined ? ` · 人均选 ${stat.averageSelected} 项` : ''}`
        : `单选 · 未作答 ${stat.unanswered} 人`;
      const options = stat.options ?? [];
      if (!options.length) {
        rows.push([label, suffix, '', 0, '0%']);
        continue;
      }
      options.forEach((option, index) => {
        rows.push([index === 0 ? label : '', index === 0 ? suffix : '', option.label, option.count, `${option.percent}%`]);
      });
      continue;
    }
    if (stat.type === 'scale') {
      rows.push([label, '评分', `均分 ${stat.average ?? '—'} / 5（${stat.answered} 人作答）`, stat.answered, '']);
      for (const bucket of stat.distribution ?? []) {
        rows.push(['', '', `${bucket.value} 分`, bucket.count, `${bucket.percent}%`]);
      }
      continue;
    }
    rows.push([label, '简答', `作答 ${stat.answered} 条（原文见「明细」）`, stat.answered, '']);
  }
  return { name: '汇总', rows };
}

function detailSheet(table: QuestionnaireExportTable): WorkbookSheet {
  const header: SheetCell[] = [
    '姓名', '班级', '提交时间', '用时(秒)',
    ...table.questions.map((question, index) => `${index + 1}. ${question.title}`),
  ];
  const rows: SheetCell[][] = [header];
  for (const row of table.rows) {
    rows.push([
      row.name,
      row.className,
      formatTime(row.submittedAt),
      Math.round(row.durationMs / 100) / 10,
      ...table.questions.map(question => formatQuestionnaireAnswer(question, row.values[question.id])),
    ]);
  }
  return { name: '明细', rows };
}

export function questionnaireWorkbook(table: QuestionnaireExportTable): Buffer {
  return xlsxWorkbook([summarySheet(table), detailSheet(table)]);
}

/** 下载文件名：`问卷-<标题>-<YYYYMMDD>.xlsx`（去掉文件名非法字符，标题截断到 40 字）。 */
export function questionnaireExportFileName(title: string, now = new Date()): string {
  const safe = [...title.replace(/[\\/:*?"<>|\r\n\t]/g, '').trim()].slice(0, 40).join('') || '未命名';
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('');
  return `问卷-${safe}-${date}.xlsx`;
}

export { questionnaireTypeLabels };
