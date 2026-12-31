import { editDistance } from './sentence-registry.ts';
import type { CorrectionEdit } from './lexicon-correction.ts';

/**
 * L2 纠错落地闸门。
 *
 * 语义纠错（LLM 提议）最容易犯的错是「自作聪明地重写」：把口语顺掉、把专名换掉、
 * 把数字四舍五入，看上去更通顺，实际是在篡改发言人的原话。
 * 闸门的作用不是判断「改得对不对」，而是筛掉「不该由机器单方面决定」的改动，
 * 把它们留给 L3 主动确认，或干脆退回原文。
 */
export type GateRejection =
  | 'empty_correction'
  | 'no_change'
  | 'too_long'
  | 'edit_ratio_exceeded'
  | 'protected_entity'
  | 'inconsistent_edits';

export interface GateOptions {
  /** 允许的编辑距离占原文比例上限。超过说明不是「纠错」而是「重写」。 */
  maxEditRatio?: number;
  /**
   * 编辑距离的绝对上限。
   *
   * 只用比例阈值在长句上会失控：真实逐字稿平均 45 字（P90 为 100 字），
   * 0.3 的比例意味着允许改 13~30 个字，模型有足够空间把整句润色成另一句话。
   * 因此比例与绝对值取小：短句由比例约束，长句由绝对值兜住。
   */
  maxAbsoluteEdits?: number;
  /** 长度膨胀上限（相对原文）。防模型把一句话扩写成两句。 */
  maxLengthRatio?: number;
  /** 必须逐字保留的词：人名、术语、会议专名等。 */
  protectedTerms?: readonly string[];
}

export interface GateResult {
  accepted: boolean;
  reason: GateRejection | '';
}

const defaultMaxEditRatio = 0.3;
const defaultMaxLengthRatio = 1.5;
/** 一句话最多允许改动的字数。按「错的字」量级设定，不随句子变长而放宽。 */
const defaultMaxAbsoluteEdits = 6;

/**
 * 抽取必须原样保留的数字：阿拉伯数字串（含小数、千分位、百分比）。
 * 中文数字不在此列——「十五」与「15」的互换属于规范化，可放行；
 * 但「15」被改成「50」这种必须是人工确认，不能被静默纠错。
 */
function numbers(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)*/g) ?? [];
}

/**
 * 校验 edits 与前后文本是否自洽：每条 edit 的 from 必须能在原文对应区间取到，
 * to 必须能在候选文对应区间取到。
 * 防止模型给出「文本改了、edits 没跟上」这种半真半假的结果。
 */
function editsConsistent(before: string, after: string, edits: readonly CorrectionEdit[]): boolean {
  for (const edit of edits) {
    if (edit.from && before.slice(edit.start, edit.end) !== edit.from) return false;
    const afterEnd = edit.start + edit.to.length;
    if (edit.to && after.slice(edit.start, afterEnd) !== edit.to) return false;
  }
  return true;
}

/**
 * 判定一次纠错是否可以自动落地。
 * 纯函数，不依赖时钟与 IO，便于把边界行为固化成回归测试。
 */
export function gateCorrection(
  before: string,
  after: string,
  edits: readonly CorrectionEdit[] = [],
  { maxEditRatio = defaultMaxEditRatio, maxAbsoluteEdits = defaultMaxAbsoluteEdits, maxLengthRatio = defaultMaxLengthRatio, protectedTerms = [] }: GateOptions = {},
): GateResult {
  if (!after.trim()) return { accepted: false, reason: 'empty_correction' };
  if (after === before) return { accepted: false, reason: 'no_change' };

  const beforeLength = Math.max(1, Array.from(before).length);
  const afterLength = Array.from(after).length;
  if (afterLength > beforeLength * maxLengthRatio) return { accepted: false, reason: 'too_long' };

  // 比例与绝对上限取小：短句由比例收紧，长句由绝对值兜住，避免长句被整体改写。
  // 用 floor 而非 ceil：阈值语义是「最多改三成」，向上取整会放宽成「可以多改一个字」。
  const allowed = Math.min(Math.floor(beforeLength * maxEditRatio), maxAbsoluteEdits);
  const distance = editDistance(before, after);
  if (distance > allowed) return { accepted: false, reason: 'edit_ratio_exceeded' };

  // 数字必须逐字保留：识别错一个数字，纪要里的金额、日期、房号就全错了。
  for (const value of numbers(before)) {
    if (!after.includes(value)) return { accepted: false, reason: 'protected_entity' };
  }
  // 保护词（人名、术语）同样必须原样出现在候选里。
  for (const term of protectedTerms) {
    if (term && before.includes(term) && !after.includes(term)) {
      return { accepted: false, reason: 'protected_entity' };
    }
  }

  if (edits.length && !editsConsistent(before, after, edits)) {
    return { accepted: false, reason: 'inconsistent_edits' };
  }

  return { accepted: true, reason: '' };
}
