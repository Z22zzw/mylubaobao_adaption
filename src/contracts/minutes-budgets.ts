/**
 * 纪要各层字数预算：提示词与接收端裁剪共用同一常量，
 * 避免「模型按 A 上限写、门禁按 B 上限裁」的两套数字漂移。
 */
export const minutesBudgets = {
  /** 实时草稿（讲台随讲随刷新）与整场兜底单块。 */
  draft: { title: 16, conclusion: 60, point: 60, points: 6, quote: 60 },
  /** 眉题三件 + 课后收口（标题 / 导语 / 要点 / 原话 / 行动与待确认）。 */
  head: { title: 32, standfirst: 72, point: 48, quote: 60, action: 60 },
} as const;
