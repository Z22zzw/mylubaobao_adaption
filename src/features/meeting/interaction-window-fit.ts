/**
 * 画布窗口式互动墙（question 节点）的行数分配（纯函数，便于单测）。
 *
 * 节点高度有限：高频问题、鲁宝宝、最新心得三组按顺序装入时，前面的长文（鲁宝宝的分享/小结）
 * 很容易把排在最后的「最新心得」挤成 0 行，只剩底部「另有 N 条」——学生刚发的心得就看不见了。
 * 因此分两轮分配：
 * 1. 保底轮：每个有内容的分组先装入「分组标题 + 首行」，保证三组都至少露一条；
 * 2. 追加轮：剩余空间按原优先级（高频问题 → 鲁宝宝 → 最新心得）继续追加行。
 * 分组内放不下的行由分组标题的「另有 N 条」汇总，不额外占行高。
 */
export type WindowGroupKey = 'questions' | 'bot' | 'reflections';

export interface WindowGroupMeasure {
  key: WindowGroupKey;
  /** 该组实际总条数（可能大于 heights.length，例如鲁宝宝只取前 2 条测量）。 */
  total: number;
  headH: number;
  innerGap: number;
  listGap: number;
  /** 可装入的候选行高度，按展示顺序。 */
  heights: number[];
}

export interface WindowCounts {
  questions: number;
  bot: number;
  reflections: number;
}

export interface WindowAllocation {
  counts: WindowCounts;
  skipped: WindowGroupKey[];
}

export const emptyWindowCounts = (): WindowCounts => ({ questions: 0, bot: 0, reflections: 0 });

export function allocateWindowRows(
  groups: readonly WindowGroupMeasure[], limit: number, groupGap: number,
): WindowAllocation {
  const counts = emptyWindowCounts();
  const skipped: WindowGroupKey[] = [];
  if (!(limit > 0)) {
    for (const group of groups) if (group.total > 0) skipped.push(group.key);
    return { counts, skipped };
  }
  let used = 0;
  let any = false;
  const active: WindowGroupMeasure[] = [];
  // 第一轮：先给每个有内容的分组保底一行，避免排在后面的分组被前面长文挤到永远不可见。
  for (const group of groups) {
    if (group.total <= 0) continue;
    if (group.heights.length === 0) { skipped.push(group.key); continue; }
    const need = (any ? groupGap : 0) + group.headH + group.innerGap + group.heights[0]!;
    if (used + need > limit) { skipped.push(group.key); continue; }
    used += need;
    any = true;
    counts[group.key] = 1;
    active.push(group);
  }
  // 第二轮：剩余空间按原优先级追加行。
  for (const group of active) {
    let count = counts[group.key];
    while (count < group.total && count < group.heights.length) {
      const extra = group.listGap + group.heights[count]!;
      if (used + extra > limit) break;
      used += extra;
      count += 1;
    }
    counts[group.key] = count;
  }
  return { counts, skipped };
}
