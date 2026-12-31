import type { CorrectionEdit } from './lexicon-correction.ts';
import { applyLexiconRules } from './lexicon-correction.ts';
import { gateCorrection, type GateOptions, type GateRejection } from './correction-gate.ts';

/**
 * 定稿纠错编排（L2）。
 *
 * 定位：挂在「字幕定稿已落库」之后、异步执行。为什么不阻塞落库：
 * caption-service.observe() 由音频帧上传驱动，是高频路径；在这里同步等一次 LLM 往返，
 * 会把定稿节奏拖慢几百毫秒。所以先落 ASR 原文，再回填纠错结果。
 *
 * 两层证据，规则优先、语义次之：
 *  1. 规则层（热词、别名）——确定性强、零成本、不会改错数字；
 *  2. 语义层（LLM 提议）——能修规则覆盖不到的同音/近音误写，但必须过闸门。
 * 语义层被闸门拒绝、超时或未注入时，一律退回规则层结果，绝不退回「无结果」。
 */

export interface CorrectionProposal {
  text: string;
  edits?: readonly CorrectionEdit[];
  /** 模型自评置信度；低于阈值时只做提示，不落地。 */
  confidence?: number;
  /** 命中人名/数字/术语歧义时置真，交给 L3 主动确认，不当场改写。 */
  needsConfirm?: boolean;
}

export type ProposeCorrection = (input: CorrectionRequest) => Promise<CorrectionProposal | null>;

export interface CorrectionRequest {
  segmentId: string;
  meetingId: string;
  rawText: string;
  /** 前若干句定稿，作为语义消歧上下文。 */
  context?: readonly string[];
  /** 本次会议的纠错词表（讲者姓名、主题术语），覆盖构造时的全局词表。 */
  hotwords?: readonly string[];
  /** 本句必须逐字保留的实体（通常是讲者姓名），由调用方按会议提供。 */
  protectedTerms?: readonly string[];
  /** 本场主题（供语义层消歧，可选）。 */
  topic?: string;
}

export interface CorrectionDecision {
  segmentId: string;
  rawText: string;
  /** 最终用于展示与纪要的文本；未改动时等于 rawText。 */
  correctedText: string;
  changed: boolean;
  source: 'rules' | 'semantic' | 'none';
  edits: readonly CorrectionEdit[];
  needsConfirm: boolean;
  /** 语义层被拒时记录原因，便于评测统计「闸门拦了多少」。 */
  rejectedReason: GateRejection | '';
}

export interface CaptionCorrectorOptions {
  hotwords?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  gate?: GateOptions;
  propose?: ProposeCorrection;
  /** 语义提议的超时上限；超时按「无提议」处理，不阻塞后续句子。 */
  timeoutMs?: number;
  /** 低于该置信度的语义改动不落地。 */
  minConfidence?: number;
  /** 语义层最多同时在途的提议请求数（默认 2）。 */
  maxConcurrentProposals?: number;
  /** 语义层等待队列上限（默认 32），超限丢最旧并计入 dropped。 */
  maxQueuedProposals?: number;
}

/** 按会议累计的纠错诊断计数（只增不减，内存态）。 */
export interface CorrectionStats {
  /** 进入纠错的非空定稿句数。 */
  attempts: number;
  /** 规则层产出改动的句数。 */
  rules: number;
  /** 语义层产出改动的句数。 */
  semantic: number;
  /** 语义结果被闸门拦下的句数。 */
  rejected: number;
  /** 语义提议超时的句数。 */
  timeout: number;
  /** 语义提议抛错的句数。 */
  error: number;
  /** 因队列过载被丢弃的语义提议句数。 */
  dropped: number;
  /** 最终产生改动（规则或语义）的句数。 */
  changed: number;
  /** 语义改写被闸门拒绝的原因分布。 */
  rejectedByReason: Partial<Record<GateRejection, number>>;
}

export interface CaptionCorrector {
  correct(request: CorrectionRequest): Promise<CorrectionDecision>;
  /** 读取某场会议的纠错诊断计数（无记录时返回全 0）。 */
  stats(meetingId: string): CorrectionStats;
}

const defaultTimeoutMs = 4_500;
const defaultMinConfidence = 0.6;
const defaultMaxConcurrentProposals = 2;
const defaultMaxQueuedProposals = 32;

type ProposalOutcome =
  | { status: 'ok'; proposal: CorrectionProposal | null }
  | { status: 'timeout' }
  | { status: 'error' }
  | { status: 'dropped' };

function unchanged(request: CorrectionRequest, rejectedReason: GateRejection | '' = ''): CorrectionDecision {
  return {
    segmentId: request.segmentId,
    rawText: request.rawText,
    correctedText: request.rawText,
    changed: false,
    source: 'none',
    edits: [],
    needsConfirm: false,
    rejectedReason,
  };
}

export function createCaptionCorrector({
  hotwords = [], aliases = {}, gate = {}, propose, timeoutMs = defaultTimeoutMs, minConfidence = defaultMinConfidence,
  maxConcurrentProposals = defaultMaxConcurrentProposals, maxQueuedProposals = defaultMaxQueuedProposals,
}: CaptionCorrectorOptions = {}): CaptionCorrector {
  const statsByMeeting = new Map<string, CorrectionStats>();
  function statsOf(meetingId: string): CorrectionStats {
    let entry = statsByMeeting.get(meetingId);
    if (!entry) {
      entry = { attempts: 0, rules: 0, semantic: 0, rejected: 0, timeout: 0, error: 0, dropped: 0, changed: 0, rejectedByReason: {} };
      statsByMeeting.set(meetingId, entry);
      if (statsByMeeting.size > 256) {
        const oldest = statsByMeeting.keys().next().value;
        if (oldest !== undefined) statsByMeeting.delete(oldest);
      }
    }
    return entry;
  }

  // 语义层并发闸：最多 2 个请求在途，等待队列上限 32，超限丢最旧（不让长课堆请求）。
  let running = 0;
  const waiters: Array<{ start: () => void; cancel: () => void }> = [];
  function drainProposals() {
    while (running < maxConcurrentProposals && waiters.length > 0) waiters.shift()!.start();
  }
  function runProposal(request: CorrectionRequest): Promise<ProposalOutcome> {
    if (!propose) return Promise.resolve({ status: 'ok', proposal: null });
    return new Promise<ProposalOutcome>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: ProposalOutcome) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(outcome);
      };
      const start = () => {
        running += 1;
        const work = Promise.resolve().then(() => propose(request)).then(
          proposal => ({ status: 'ok' as const, proposal }),
          () => ({ status: 'error' as const }),
        );
        // 不能 unref：调用方正在 await 时，unref 会让进程被判空闲而提前退出。
        const timeout = new Promise<ProposalOutcome>(resolveTimeout => {
          timer = setTimeout(() => resolveTimeout({ status: 'timeout' }), timeoutMs);
        });
        void Promise.race([work, timeout]).then(outcome => {
          running -= 1;
          drainProposals();
          finish(outcome);
        });
      };
      const cancel = () => finish({ status: 'dropped' });
      if (running < maxConcurrentProposals) {
        start();
        return;
      }
      if (waiters.length >= maxQueuedProposals) waiters.shift()?.cancel();
      waiters.push({ start, cancel });
    });
  }

  async function correct(request: CorrectionRequest): Promise<CorrectionDecision> {
    const raw = request.rawText;
    if (!raw.trim()) return unchanged(request);
    const stats = statsOf(request.meetingId);
    stats.attempts += 1;

    // 词表按会议覆盖：讲者姓名、主题术语每次都不一样，不能靠全局常量。
    const activeHotwords = request.hotwords ?? hotwords;
    const gateOptions: GateOptions = request.protectedTerms
      ? { ...gate, protectedTerms: request.protectedTerms }
      : gate;

    // 第一层：规则纠错。它是后面语义层的基线，也保证「没有模型也在纠错」。
    const rules = applyLexiconRules(raw, { hotwords: activeHotwords, aliases });
    const rulesAccepted = rules.changed && gateCorrection(raw, rules.text, rules.edits, gateOptions).accepted;
    const rulesDecision = (): CorrectionDecision => rulesAccepted
      ? {
        segmentId: request.segmentId, rawText: raw, correctedText: rules.text, changed: true,
        source: 'rules', edits: rules.edits, needsConfirm: false, rejectedReason: '',
      }
      : unchanged(request);
    const finishRules = () => {
      if (rulesAccepted) { stats.rules += 1; stats.changed += 1; }
      return rulesDecision();
    };

    if (!propose) return finishRules();

    // 第二层：语义提议。异常、超时、空结果统统一律退回规则层。
    const outcome = await runProposal(request);
    if (outcome.status === 'timeout') stats.timeout += 1;
    else if (outcome.status === 'error') stats.error += 1;
    else if (outcome.status === 'dropped') stats.dropped += 1;
    const proposal = outcome.status === 'ok' ? outcome.proposal : null;
    if (!proposal?.text) return finishRules();

    // 需要人工确认的实体歧义：不改写，透传给 L3。
    if (proposal.needsConfirm) {
      if (rulesAccepted) { stats.rules += 1; stats.changed += 1; }
      return {
        segmentId: request.segmentId,
        rawText: raw,
        correctedText: rulesAccepted ? rules.text : raw,
        changed: rulesAccepted,
        source: rulesAccepted ? 'rules' : 'none',
        edits: rulesAccepted ? rules.edits : [],
        needsConfirm: true,
        rejectedReason: '',
      };
    }

    if ((proposal.confidence ?? 1) < minConfidence) {
      if (rulesAccepted) { stats.rules += 1; stats.changed += 1; }
      return rulesAccepted
        ? {
          segmentId: request.segmentId, rawText: raw, correctedText: rules.text, changed: true,
          source: 'rules', edits: rules.edits, needsConfirm: true, rejectedReason: '',
        }
        : { ...unchanged(request), needsConfirm: true };
    }

    // 决策依赖语义结果本身，因此用规则结果作为它的下限基线：
    // 语义提议若把热词改回去，等于倒退，此时保留规则结果。
    const candidate = proposal.text;
    const gateResult = gateCorrection(rulesAccepted ? rules.text : raw, candidate, proposal.edits ?? [], gateOptions);
    if (!gateResult.accepted) {
      stats.rejected += 1;
      if (gateResult.reason) {
        stats.rejectedByReason[gateResult.reason] = (stats.rejectedByReason[gateResult.reason] ?? 0) + 1;
      }
      if (rulesAccepted) { stats.rules += 1; stats.changed += 1; }
      return rulesAccepted
        ? {
          segmentId: request.segmentId, rawText: raw, correctedText: rules.text, changed: true,
          source: 'rules', edits: rules.edits, needsConfirm: false, rejectedReason: gateResult.reason,
        }
        : unchanged(request, gateResult.reason);
    }

    // 语义提议若把热词改回原文，不能连规则纠错的成果一起丢掉：
    // 此时退回规则结果，而不是判定「无改动」。
    if (candidate === raw) {
      if (rulesAccepted) { stats.rules += 1; stats.changed += 1; }
      return rulesAccepted
        ? {
          segmentId: request.segmentId, rawText: raw, correctedText: rules.text, changed: true,
          source: 'rules', edits: rules.edits, needsConfirm: false, rejectedReason: '',
        }
        : unchanged(request);
    }

    stats.semantic += 1;
    stats.changed += 1;
    return {
      segmentId: request.segmentId,
      rawText: raw,
      correctedText: candidate,
      changed: true,
      source: 'semantic',
      // edits 只采信与语义候选同源的版本：规则 edits 的偏移量贴到语义文本上会错位。
      edits: proposal.edits ?? [],
      needsConfirm: false,
      rejectedReason: '',
    };
  }

  return {
    correct,
    stats(meetingId: string): CorrectionStats {
      const entry = statsByMeeting.get(meetingId);
      return entry ? { ...entry, rejectedByReason: { ...entry.rejectedByReason } } : { attempts: 0, rules: 0, semantic: 0, rejected: 0, timeout: 0, error: 0, dropped: 0, changed: 0, rejectedByReason: {} };
    },
  };
}
