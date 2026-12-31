export interface MinutesCoverage {
  segmentCount: number;
  firstSegmentId: string;
  lastSegmentId: string;
  startMs: number;
  endMs: number;
}

/** 标准会议纪要的五个结构分区。 */
export type MinutesSectionId = 'agenda' | 'discussion' | 'decision' | 'action' | 'open';

export const minutesSectionLabels: Record<MinutesSectionId, string> = {
  agenda: '议题',
  discussion: '讨论要点',
  decision: '决议',
  action: '行动项',
  open: '待确认',
};

export interface MinutesEvidence {
  text: string;
  quote: string;
  startMs: number;
  endMs: number;
  /** 该要点归属的纪要分区；缺省视为讨论要点。 */
  section?: MinutesSectionId;
}

/** 按分区组织的结构化纪要条目。 */
export interface MinutesSection {
  id: MinutesSectionId;
  items: string[];
}

/**
 * 成文总结里的一条出处：指向一条已核对的原文依据。
 * e 是 evidence 的 1 基编号（成文输入里以 E01 呈现），at 是 mm:ss，
 * quote 必须逐字来自该条 evidence.quote——渲染层据此在结论下方给出可核对的时间戳原话。
 */
export interface MinutesRef {
  e: number;
  at: string;
  quote: string;
}

/**
 * 成文总结里的一个结构化要点：一句观点 + 可选支撑。
 * claim 是可独立成立的结论/判断（带序号渲染为小点）；detail 是必要的说明、数据或原因。
 * 这样总结不再是平铺的句子流，而是「观点—支撑」两级结构。
 */
export interface MinutesSummaryPoint {
  claim: string;
  detail?: string;
  /** 该观点对应的原文出处；旧数据没有，渲染层省略出处行。 */
  refs?: MinutesRef[];
}

/** 阶段纪要里的一条要点，at 为该要点在课堂内的大致时间（mm:ss）。 */
export interface MinutesPhasePoint {
  text: string;
  at: string;
}

/**
 * 会中阶段纪要：按课堂推进自动整理的一个阶段（主题—结论—要点—可选原话）。
 * 讲台「课堂纪要」按阶段脉络呈现；阶段结论同时作为鲁宝宝阶段小结（≤80 字）。
 */
export interface MinutesPhase {
  sequence: number;
  startMs: number;
  endMs: number;
  title: string;
  conclusion: string;
  points: MinutesPhasePoint[];
  quote?: string;
  quoteAt?: string;
}

/** 成文总结里的一条课堂原话：时间戳由服务端按字幕时间生成。 */
export interface MinutesQuote {
  text: string;
  at: string;
}

/**
 * 会后成文总结：把碎片要点通读归纳成有条理的完整总结。
 * points 为结构化观点（首选）；paragraphs 保留兼容旧版本成文段落。
 * 与碎片 evidence 共存、互不替代。
 */
export interface MinutesSummarySection {
  id: MinutesSectionId;
  paragraphs: string[];
  points?: MinutesSummaryPoint[];
}

/**
 * 方案一（杂志正文层级）的成文条目：一个议题 + 一句结论 + 一句依据。
 * id 为议题名（不再强制五分区枚举），按重要性排序；与旧的 sections 共存、互不替代。
 * insight 是这条结论意味着什么（风险/代价/前提/下一步），仅关键议题给出；
 * refs 是原文出处，渲染层在结论下方以「时间 + 原话」呈现。
 */
export interface MinutesTopic {
  id: string;
  claim: string;
  detail?: string;
  insight?: string;
  refs?: MinutesRef[];
}

export interface MinutesSummary {
  overview: string;
  sections: MinutesSummarySection[];
  generatedAt: number;
  /** 方案一新增：一句精准会议主标题；缺省时渲染层用 overview 首句兜底。 */
  title?: string;
  /** 导语（standfirst）：补足主标题没说清的范围与代价，25~45 字。 */
  standfirst?: string;
  /** 方案一新增：按议题重组的核心条目；存在时成文视图优先渲染 topics。 */
  topics?: MinutesTopic[];
  /** 方案一新增：最具洞察力的一句原文金句，单独引文块呈现。 */
  quote?: string;
  /** 金句的时间戳（mm:ss），与 quote 一同出现。 */
  quoteAt?: string;
  /** 课堂总结：核心要点（最多 3 条）。 */
  keyPoints?: string[];
  /** 课堂总结：阶段回顾（来自已核对的阶段纪要）；缺省时回退旧版议题结构。 */
  phases?: MinutesPhase[];
  /** 课堂总结：课堂原话（1–3 条，逐字来自逐字稿）。 */
  quotes?: MinutesQuote[];
  /** 课堂总结：课后行动（仅课堂上明确布置时出现）。 */
  actions?: string[];
  /** 课堂总结：待确认（仅课堂上确实留下未决问题时出现）。 */
  openQuestions?: string[];
  /**
   * 课后收口是否已完成（原话/行动/待确认已补）。
   * 课中渐进生成的眉题同样有标题/导语/要点，false 表示收口尚未完成、retry 仍可继续补；
   * 旧数据缺省视为已收口。
   */
  closed?: boolean;
}

function quoteKey(text: string) {
  return text.replace(/\s+/g, '').replace(/[，。！？、；：,.!?;:"“”'‘’]/g, '');
}

/**
 * 阶段回顾里的原话若已列入「课堂原话」，总结文档不再在阶段下重复同一句；
 * 只在阶段出现、未被「课堂原话」收录的原话仍随阶段显示。
 */
export function phaseQuoteDuplicated(phase: MinutesPhase, quotes: MinutesQuote[] | undefined): boolean {
  const text = phase.quote?.trim();
  if (!text) return false;
  const key = quoteKey(text);
  return (quotes ?? []).some(quote => quote?.text && quoteKey(quote.text) === key);
}

/** 课堂总结是否使用新结构（有任一新栏目即走文档式总结渲染）。 */export function hasClassSummaryFields(summary: MinutesSummary): boolean {
  return !!(summary.keyPoints?.length || summary.phases?.length || summary.quotes?.length ||
    summary.actions?.length || summary.openQuestions?.length);
}

/** 成文视图统一取值：优先方案一 topics，兼容旧 sections 的 claim/detail 两级结构。 */
export function summaryTopics(summary: MinutesSummary): MinutesTopic[] {
  if (summary.topics?.length) return summary.topics;
  return summary.sections.flatMap(section => sectionPoints(section).map(point => ({
    id: minutesSectionLabels[section.id],
    claim: point.claim,
    ...(point.detail ? { detail: point.detail } : {}),
    ...(point.refs?.length ? { refs: point.refs } : {}),
  })));
}

/**
 * 取分区的结构化观点：新数据用 points；旧数据只有 paragraphs 时，
 * 把每个段落视为一条观点，保证渲染层始终拿到同一套「观点—支撑」结构。
 */
export function sectionPoints(section: MinutesSummarySection): MinutesSummaryPoint[] {
  if (section.points?.length) return section.points;
  return section.paragraphs.filter(Boolean).map(claim => ({ claim }));
}

/** 画布上屏用的单条纪要要点，时间戳用于节点式重点列表。 */
export interface MinutesPoint {
  text: string;
  section: MinutesSectionId;
  /** mm:ss，来自该条证据的起始字幕时间。 */
  at: string;
  /** 手动置顶的金句：不显示分区/时间元信息，区别于自动生成的证据条目。 */
  manual?: boolean;
  /** 覆盖分区标签：实时逐字稿没有分区语义时显示「实时转写」，不伪造决议/行动项。 */
  label?: string;
}

/**
 * 明确结论词：只有决议分区且含这些词的原文才允许作为上屏金句。
 * 讨论、议程、待确认一律不做金句，避免把未定的话包装成"结论"。
 * 服务端与前端共用同一套判定，保证金句口径一致。
 */
const conclusionPattern = /(决定|确定|通过|结论是|结论如下|一致同意|达成共识|就这么定|定为|最终确定|确认)/u;
const pendingPattern = /(待确认|未确认|尚未确认|推迟|再议|待定)/u;
export function isConclusionText(text: string): boolean {
  return conclusionPattern.test(text) && !pendingPattern.test(text);
}

/** 画布结构化视图：金句轮播候选 + 节点式重点时间线。 */
/** 实时纪要草稿：当前尚未定稿的这一段要点，15～20 秒原地刷新；定稿后转为 MinutesPhase。 */
export interface MinutesDraft {
  title: string;
  conclusion: string;
  points: string[];
  quote?: { text: string; at: string };
  /** 草稿覆盖的起点（会议时间轴毫秒）。 */
  startMs: number;
  endMs: number;
  updatedAt: number;
  /** 当前正在请求模型更新本段（只表示请求在途，不阻塞已有草稿显示）。 */
  updating?: boolean;
}

/** 窗口被判为「无课堂新信息」而跳过的原因（模型给 + 系统兜底）。 */
export type MinutesSkipReason =
  | 'chitchat'
  | 'duplicate'
  | 'admin'
  | 'noise'
  | 'low_value'
  | 'residual'
  | 'unknown';

/** 被跳过窗口的记录（可核对、可恢复，不再静默丢弃）。 */
export interface MinutesSkip {
  sequence: number;
  startMs: number;
  endMs: number;
  chars: number;
  captionCount: number;
  reason: MinutesSkipReason;
  note: string;
  /** 原文摘要（用于列表一眼识别）。 */
  preview: string;
  createdAt: number;
}

/** 字段级闸门拒绝计数：诊断行可见，避免「写了但被静默丢弃」。 */
export interface MinutesDroppedFields {
  title: number;
  conclusion: number;
  point: number;
  quote: number;
}

/** 课中实时整理状态：用于空态/失败态如实提示，不再永久显示「进行中」。 */
export interface MinutesLiveStatus {
  state: 'idle' | 'drafting' | 'finalizing' | 'retrying' | 'error' | 'noop' | 'silent';
  /** silent 状态：采音仍在出帧，但连续未识别到新定稿字幕的秒数。 */
  silentSeconds?: number;
  /** 最近一次整理失败原因（error/retrying 时有）。 */
  lastError?: string;
  /** 本场已定稿字幕字数。 */
  captionChars?: number;
  /** 尚未整理进阶段的字幕字数。 */
  openChars?: number;
  /** 自动重试时间（毫米秒时间戳）。 */
  retryAt?: number;
}

/** 生成中的字段级增量：模型 token 已输出但整行 JSON 尚未校验落库的部分，只做实时预览。 */
export type MinutesStreamField = 'title' | 'standfirst' | 'conclusion' | 'point' | 'quote';

export interface MinutesStream {
  runId: string;
  scope: 'draft' | 'head';
  /** 当前未完成行里已输出的字段（正在增长，未校验）。 */
  title?: string;
  standfirst?: string;
  conclusion?: string;
  points?: string[];
  quote?: string;
  /** 正在输出、末尾应显示光标的字段。 */
  active?: { field: MinutesStreamField };
  updatedAt: number;
}

export interface MinutesView {
  highlights: MinutesPoint[];
  points: MinutesPoint[];
  /** 数据来源：generated=已生成纪要 / live=实时逐字稿。无示例数据，空态由渲染层处理。 */
  source?: 'generated' | 'live';
  /** 会后成文总结：定稿后存在；渲染层据此在结束态显示成文视图而非碎片骨架。 */
  narrative?: MinutesSummary;
  /** 正在整理：课中为有未覆盖定稿且正在检查/等待下一次检查；结束后为收口导语正在逐行整理。 */
  pending?: boolean;
  /** 会中阶段纪要：讲台「课堂纪要」按阶段呈现，不再上屏流水时间轴。 */
  phases?: MinutesPhase[];
  /** 最近一行实时转写（仅进行中），在阶段纪要底部单行显示直播感。 */
  liveText?: string;
  /** 会中实时草稿：当前正在讲的这一段，原地刷新；无草稿时省略。 */
  draft?: MinutesDraft;
  /** 模型正在生成中的字段增量（草稿 / 眉题各一条），用于逐字上屏。 */
  stream?: { draft?: MinutesStream; head?: MinutesStream };
  /** 课中实时整理状态（进行中/失败/重试），课中空态与失败提示用。 */
  liveStatus?: MinutesLiveStatus;
}

export interface MeetingMinutesVersion {
  text: string;
  kind: 'incremental' | 'final';
  revision: number;
  updatedAt: number;
  coverage: MinutesCoverage;
  transcriptIncomplete: boolean;
  evidence?: MinutesEvidence[];
  /** 结构化分层视图；缺省时渲染层回退到扁平 text（兼容旧版本）。 */
  sections?: MinutesSection[];
  /** 会后成文总结：通读全部要点归纳的完整总结；缺省时渲染层回退到 sections/text。 */
  summary?: MinutesSummary;
  /** 实时逐字稿层：未定稿时直接上屏的原文，不经过 LLM，零成本。 */
  liveTranscript?: string;
  /** 会中阶段纪要：每生成一个阶段追加一条，归档与成文总结阶段回顾共用。 */
  phases?: MinutesPhase[];
}

/** 纪要诊断（只读，不暴露密钥或学生隐私）：回答「为什么还没出下一段」。 */
export interface MinutesDiagnostics {
  contractVersion: string;
  /** 本场已定稿字幕总字数。 */
  captionChars: number;
  /** 字数账本四元（任意时刻 capturedChars = summarizedChars + skippedChars + pendingChars，旧场缺少跳过记录时除外）。 */
  capturedChars: number;
  summarizedChars: number;
  skippedChars: number;
  pendingChars: number;
  skippedWindows: number;
  skippedByReason: Partial<Record<MinutesSkipReason, number>>;
  /** 字段级闸门累计拒绝次数（本次进程内，按场累计）。 */
  droppedFields?: MinutesDroppedFields;
  /** 阶段游标已覆盖到的时间（毫秒，从开课起算）。 */
  coveredToMs: number;
  /** 游标之后尚未整理的定稿字数。 */
  openChars: number;
  phaseCount: number;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  /** draft=实时草稿已更新 / emit=阶段已定稿 / error=最近一次请求失败（hold 仅旧场兼容）。 */
  lastAction: 'draft' | 'emit' | 'hold' | 'error' | null;
  lastReason: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  /** 当前有模型检查在途（草稿/定稿或课后收口）。 */
  checking: boolean;
  summaryPending: boolean;
  /** 当前窗口已被模型判定为没有新信息，界面上保留的是上一版总结。 */
  draftWindowNoop?: boolean;
  /** 当前草稿最后更新时间（无草稿为 null）。 */
  draftUpdatedAt?: number | null;
  /** 预计下一次草稿更新检查时间（无则为 null）。 */
  nextDraftAt?: number | null;
  /** 实时纪要请求是否在途。 */
  draftInFlight?: boolean;
  /** 本场字幕纠错累计计数（未注入纠错器时缺省）。 */
  correction?: {
    attempts: number;
    rules: number;
    semantic: number;
    rejected: number;
    timeout: number;
    error: number;
    dropped: number;
    changed: number;
    /** 语义改写被闸门拒绝的原因分布（只影响字幕原文，不影响纪要）。 */
    rejectedByReason?: Partial<Record<string, number>>;
  };
}

export interface MeetingMinutes {
  meetingId: string;
  enabled: boolean;
  providerId: string | null;
  status: 'idle' | 'waiting' | 'updating' | 'ready' | 'finalizing' | 'final' | 'empty' | 'error';
  version: MeetingMinutesVersion | null;
  error: string | null;
}

/** 出处时钟：mm:ss（超过一小时补小时位），用于结论下方的定位标注。 */
export function minutesRefClock(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(seconds / 3600);
  const pads = (value: number) => String(value).padStart(2, '0');
  const clock = `${pads(Math.floor(seconds / 60) % 60)}:${pads(seconds % 60)}`;
  return hours ? `${pads(hours)}:${clock}` : clock;
}

/** 阶段纪要的一行时间范围：mm:ss–mm:ss。 */
export function minutesPhaseRange(phase: Pick<MinutesPhase, 'startMs' | 'endMs'>): string {
  return `${minutesRefClock(phase.startMs)}–${minutesRefClock(phase.endMs)}`;
}

/**
 * 零等待结构化总结：优先用千问成文总结；未生成时直接把已核对的分区要点拼成分段总结。
 * 这段逻辑纯本地、毫秒级，确保结束会议后展开看到的不是扁平流水账，而是分区成文骨架。
 * 骨架同时给出 topics：每条要点挂上它自己的 evidence 编号与原文出处，
 * 于是「定稿即上屏」的那一帧就已经带真实出处，不必等模型成文。
 */
export function buildInstantSummary(version: MeetingMinutesVersion): MinutesSummary | undefined {
  if (version.summary) return version.summary;
  const phases = version.phases?.length ? version.phases : undefined;
  const grouped = new Map<MinutesSectionId, string[]>();
  const refsOf = new Map<string, MinutesRef[]>();
  const collect = (id: MinutesSectionId, text: string, ref?: MinutesRef) => {
    const value = text.trim();
    if (!value) return;
    const bucket = grouped.get(id) ?? [];
    if (!bucket.includes(value)) bucket.push(value);
    grouped.set(id, bucket);
    if (ref) refsOf.set(value, [...(refsOf.get(value) ?? []), ref]);
  };
  if (version.sections?.length) {
    for (const section of version.sections) {
      for (const item of section.items) collect(section.id, item);
    }
  } else if (version.evidence?.length) {
    for (const item of version.evidence) collect(item.section ?? 'discussion', item.text);
  }
  // evidence 是唯一可信的出处来源：编号与时间戳直接来自已核对的字幕片段。
  for (const [index, item] of (version.evidence ?? []).entries()) {
    collect(item.section ?? 'discussion', item.text, {
      e: index + 1, at: minutesRefClock(item.startMs), quote: item.quote,
    });
  }
  const order: MinutesSectionId[] = ['agenda', 'discussion', 'decision', 'action', 'open'];
  const sections: MinutesSummarySection[] = order.flatMap(id => {
    const items = grouped.get(id);
    if (!items?.length) return [];
    const points: MinutesSummaryPoint[] = items.map(claim => ({
      claim, ...(refsOf.get(claim)?.length ? { refs: refsOf.get(claim)! } : {}),
    }));
    // paragraphs 仅为旧版本导出/兼容保留；上屏与朗读一律优先 points。
    const paragraph = items.join('；').replace(/[；;。！？!?]+$/u, '') + '。';
    return [{ id, paragraphs: [paragraph], points }];
  });
  if (!sections.length && !phases) return undefined;
  return {
    overview: '', sections, generatedAt: version.updatedAt,
    ...(phases ? { phases } : {}),
  };
}

/**
 * 朗读专用：把结构化总结连成自然口语，不用换行制造生硬停顿。
 * 课堂总结新结构（核心要点 / 阶段回顾 / 原话 / 行动 / 待确认）优先；旧版议题结构继续兼容。
 */
export function minutesSpeechText(summary: MinutesSummary): string {
  const clean = (text: string | undefined) => (text ?? '').replace(/\s+/gu, '').replaceAll(/[；;]/gu, '，')
    .replace(/[。！？!?，,]+$/u, '').trim();
  const blocks: string[] = [];
  const title = clean(summary.title);
  if (title) blocks.push(title);
  const deck = clean(summary.standfirst || summary.overview);
  if (deck) blocks.push(deck);
  if (hasClassSummaryFields(summary)) {
    const points = (summary.keyPoints ?? []).map(clean).filter(Boolean);
    if (points.length) blocks.push(`核心要点，${points.join('，')}`);
    for (const phase of summary.phases ?? []) {
      const body = [clean(phase.title), clean(phase.conclusion), ...(phase.points ?? []).map(point => clean(point.text))]
        .filter(Boolean).join('，');
      if (body) blocks.push(body);
    }
    const quotes = (summary.quotes ?? []).map(quote => clean(quote.text)).filter(Boolean);
    if (quotes.length) blocks.push(`课堂原话，${quotes.join('，')}`);
    const actions = (summary.actions ?? []).map(clean).filter(Boolean);
    if (actions.length) blocks.push(`课后行动，${actions.join('，')}`);
    const open = (summary.openQuestions ?? []).map(clean).filter(Boolean);
    if (open.length) blocks.push(`待确认，${open.join('，')}`);
    return blocks.length ? blocks.join('。') + '。' : '';
  }
  // 相邻同议题合并为一段，只在议题切换时读一次前缀；避免旧数据降级后每句都念「讨论要点」。
  let currentId = '';
  let bodies: string[] = [];
  const flush = () => {
    if (!bodies.length) return;
    blocks.push(currentId ? `${currentId}，${bodies.join('，')}` : bodies.join('，'));
    bodies = [];
  };
  for (const topic of summaryTopics(summary)) {
    const body = [topic.claim, topic.detail, topic.insight].filter(Boolean).map(clean).join('，');
    if (!body) continue;
    if (topic.id !== currentId) { flush(); currentId = topic.id; }
    bodies.push(body);
  }
  flush();
  const quote = clean(summary.quote);
  if (quote) blocks.push(`本次会议的一句话总结，${quote}`);
  return blocks.length ? blocks.join('。') + '。' : '';
}

/** 把纪要版本渲染成可导出的成文文本：优先成文总结，回退到碎片/分区文本。 */
export function minutesNarrativeText(version: MeetingMinutesVersion): string {
  if (version.summary) {
    const summary = version.summary;
    const blocks: string[] = [];
    if (summary.title) blocks.push(summary.title);
    const deck = summary.standfirst || summary.overview;
    if (deck) blocks.push(deck);
    if (hasClassSummaryFields(summary)) {
      if (summary.keyPoints?.length) {
        blocks.push('核心要点\n' + summary.keyPoints.map(point => '· ' + point).join('\n'));
      }
      if (summary.phases?.length) {
        blocks.push('阶段回顾\n' + summary.phases.map(phase =>
          `${String(phase.sequence).padStart(2, '0')} ${minutesPhaseRange(phase)} ${phase.title}\n${phase.conclusion}` +
          (phase.points?.length ? '\n' + phase.points.map(point => `  · ${point.at} ${point.text}`).join('\n') : '') +
          (phase.quote && !phaseQuoteDuplicated(phase, summary.quotes)
            ? `\n  原话：“${phase.quote}”${phase.quoteAt ? `（${phase.quoteAt}）` : ''}` : '')).join('\n\n'));
      }
      if (summary.quotes?.length) {
        blocks.push('课堂原话\n' + summary.quotes.map(quote => `${quote.at} “${quote.text}”`).join('\n'));
      }
      if (summary.actions?.length) blocks.push('课后行动\n' + summary.actions.map(item => '· ' + item).join('\n'));
      if (summary.openQuestions?.length) blocks.push('待确认\n' + summary.openQuestions.map(item => '· ' + item).join('\n'));
      blocks.push('来源说明：依据本场定稿字幕整理，时间从开课起算。');
      return blocks.join('\n\n');
    }
    for (const topic of summaryTopics(summary)) {
      const body = [topic.claim, topic.detail, topic.insight].filter(Boolean).join(' —— ');
      // 出处随文导出：时间 + 原话，保证导出的总结同样可核对。
      const source = topic.refs?.length
        ? '\n' + topic.refs.map(ref => `  ${ref.at} ${ref.quote}`).join('\n') : '';
      blocks.push(`${topic.id}\n${body}${source}`);
    }
    if (summary.quote) blocks.push(`金句：${summary.quote}${summary.quoteAt ? `（${summary.quoteAt}）` : ''}`);
    return blocks.join('\n\n');
  }
  if (version.sections?.length) {
    return version.sections
      .map(section => `${minutesSectionLabels[section.id]}\n${section.items.map(item => '· ' + item).join('\n')}`)
      .join('\n\n');
  }
  return version.text;
}
