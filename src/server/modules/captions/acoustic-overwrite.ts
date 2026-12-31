/**
 * L1 声学流式覆写。
 *
 * 只解决一件事：把连续的 partial 结果整理成「稳定前缀 + 可覆盖尾部」的灰字，
 * 既不整句重排（会让灰字大幅跳动），也不死守旧文本（会长期显示错误识别）。
 *
 * 纯函数式状态机，无 IO、无时钟副作用（时钟可注入），便于在服务端复用与测试。
 */

export interface AsrPartialEvent {
  text: string;
  /** 该结果覆盖到的音频末尾（毫秒）。厂商重传时会回退，必须能识别。 */
  audioEndMs: number;
  /** 厂商声明的稳定前缀长度；0 表示未声明。 */
  stablePrefixLen?: number;
}

export type DraftReason = 'stale' | 'initial' | 'appended' | 'overwritten' | 'wide_rewrite' | 'duplicate';

export interface DraftDecision {
  /** 是否应当推给前端。false 时 text 仍是当前最新草稿。 */
  emit: boolean;
  text: string;
  stablePrefixLen: number;
  reason: DraftReason;
}

export interface AcousticOverwriteOptions {
  /** 允许改动的尾部字数。 */
  overwriteChars?: number;
  /** 两次推送的最小间隔；未攒够新字时靠它兜底。 */
  flushMs?: number;
  /** 攒够多少个新字就允许推送。 */
  minNewChars?: number;
  clock?: () => number;
}

export function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

/** 单句的 L1 状态机。每句一个实例，句末结束即丢弃。 */
export class AcousticOverwriter {
  readonly #overwriteChars: number;
  readonly #flushMs: number;
  readonly #minNewChars: number;
  readonly #clock: () => number;
  #text = '';
  #stable = 0;
  #lastAudioEndMs = -1;
  #lastEmitMs: number | null = null;

  constructor({
    overwriteChars = 12, flushMs = 180, minNewChars = 2, clock = () => performance.now(),
  }: AcousticOverwriteOptions = {}) {
    this.#overwriteChars = overwriteChars;
    this.#flushMs = flushMs;
    this.#minNewChars = minNewChars;
    this.#clock = clock;
  }

  get text(): string {
    return this.#text;
  }

  get stablePrefixLen(): number {
    return this.#stable;
  }

  feed(partial: AsrPartialEvent): DraftDecision {
    // 厂商重传会让音频时间戳回退；这类 partial 必须丢弃，
    // 否则灰字会先前进再倒退，用户看到的是「识别在乱跳」。
    if (partial.audioEndMs < this.#lastAudioEndMs) {
      return { emit: false, text: this.#text, stablePrefixLen: this.#stable, reason: 'stale' };
    }
    this.#lastAudioEndMs = partial.audioEndMs;

    const incoming = partial.text;
    if (!incoming) {
      return { emit: false, text: this.#text, stablePrefixLen: this.#stable, reason: 'duplicate' };
    }

    const previous = this.#text;
    if (!previous) {
      this.#text = incoming;
      // 首帧也要采纳厂商声明：句中出现得晚时，第一帧就可能已带锁定前缀。
      this.#stable = Math.min(partial.stablePrefixLen ?? 0, incoming.length);
      this.#lastEmitMs = this.#clock();
      return { emit: true, text: incoming, stablePrefixLen: this.#stable, reason: 'initial' };
    }

    const common = commonPrefixLength(previous, incoming);
    // 厂商声明了稳定前缀时以它为准，但不能超过两版真实的公共前缀，
    // 否则会把「内容已变」的位置也锁住，产生自相矛盾的文本。
    const vendorStable = Math.min(partial.stablePrefixLen ?? 0, common);
    // 未声明时按窗口推断：最多允许改动尾部 N 字。
    const windowStable = Math.max(0, Math.min(common, previous.length - this.#overwriteChars));
    let stable = Math.max(vendorStable, windowStable);
    if (vendorStable) stable = Math.min(stable, common);
    stable = Math.min(stable, incoming.length);

    const merged = previous.slice(0, stable) + incoming.slice(stable);
    if (merged === previous) {
      return { emit: false, text: previous, stablePrefixLen: this.#stable, reason: 'duplicate' };
    }

    let reason: DraftReason = incoming.length > previous.length && stable >= previous.length
      ? 'appended' : 'overwritten';
    if (common < previous.length - this.#overwriteChars) {
      // 改动越过了覆写窗口（厂商整句重识别）。接受结果更准，但单独标记，
      // 供抖动率指标与「该不该缩小窗口」的调参证据使用。
      reason = 'wide_rewrite';
    }

    // 注意：即使因限流不推送，内部草稿也已推进。草稿是「当前最新」，推送是「已上屏」。
    this.#text = merged;
    this.#stable = stable;
    const now = this.#clock();
    const grewEnough = merged.length - previous.length >= this.#minNewChars;
    const waitedEnough = this.#lastEmitMs === null ||
      (now - this.#lastEmitMs) * 1_000 >= this.#flushMs;
    // 节流只该压「纯追加」：那时屏幕上少几个字，滞后可接受。
    // 一旦已有字符被改写，留在屏幕上的就是已知错误的内容，必须立即刷新。
    const replacedExisting = common < previous.length;
    if (!grewEnough && !waitedEnough && !replacedExisting) {
      return { emit: false, text: merged, stablePrefixLen: stable, reason };
    }
    this.#lastEmitMs = now;
    return { emit: true, text: merged, stablePrefixLen: stable, reason };
  }
}
