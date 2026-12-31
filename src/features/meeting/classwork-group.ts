import type { AssignmentExportRow } from '../../contracts/submission-export.ts';
import type { InteractionQuestion } from '../../contracts/interaction.ts';

/**
 * 课堂作业按学生聚合：一个学生一张卡片。
 *
 * 同一个人多次提交按「归档」处理，不覆盖、不合并正文：
 * - 卡片正面取最近一次（submissions[0]），并给出总次数；
 * - 展开后按时间倒序列出全部提交（第 N 次 + 时间）。
 * 姓名与班级共同构成身份键，避免同名不同班被并成一张卡。
 */
export interface ClassworkStudent {
  key: string;
  name: string;
  className: string;
  /** 最近一次提交在最前，其余按时间倒序。 */
  submissions: AssignmentExportRow[];
  questions: InteractionQuestion[];
  reflections: InteractionQuestion[];
}

export function groupClasswork(
  rows: AssignmentExportRow[],
  questions: InteractionQuestion[],
  reflections: InteractionQuestion[],
): ClassworkStudent[] {
  const groups = new Map<string, ClassworkStudent>();
  for (const row of rows) {
    const key = `${row.name}\u0000${row.className}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key, name: row.name || '未填写姓名', className: row.className,
        submissions: [], questions: [], reflections: [],
      };
      groups.set(key, group);
    }
    group.submissions.push(row);
  }
  for (const group of groups.values()) {
    group.submissions.sort((a, b) => (b.submittedAt ?? 0) - (a.submittedAt ?? 0));
  }
  for (const item of questions) {
    const name = item.authorName?.trim();
    if (!name) continue;
    for (const group of groups.values()) if (group.name === name) group.questions.push(item);
  }
  for (const item of reflections) {
    const name = item.authorName?.trim();
    if (!name) continue;
    for (const group of groups.values()) if (group.name === name) group.reflections.push(item);
  }
  // 卡片墙按最近一次提交排序：刚交作业的学生浮到最前。
  return [...groups.values()].sort((a, b) =>
    (b.submissions[0]?.submittedAt ?? 0) - (a.submissions[0]?.submittedAt ?? 0));
}
