import { MeetingRequestError } from './meeting-api.ts';

export type PendingFrame = { sequence: number; startedAt: number; bytes: ArrayBuffer; discontinuity: boolean };

export type UploadQueueOptions = {
  /** 同时在途的请求数（默认 1）。服务端允许小窗口乱序，按序号重排后再送识别器。 */
  concurrency?: number;
  /** 按实测 RTT 自动聚合小帧（仅字幕用）：本机毫秒级 RTT 不聚合，云端高延迟按 100~300ms 一批。 */
  adaptiveBatch?: boolean;
  /** 单帧字节数（100ms@16k/16bit=3200B），用于换算批大小。 */
  frameBytes?: number;
};

const retryBaseMs = 200;
const retryMaxMs = 5_000;
const maximumRetryShift = 5;

/** 等待，或被关闭打断；这里不抛错，交给 drain 的循环条件收尾。 */
function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => {
      globalThis.clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = globalThis.setTimeout(done, milliseconds);
    signal.addEventListener('abort', done, { once: true });
  });
}

export class UploadQueue {
  private readonly abort = new AbortController();
  private readonly frames: PendingFrame[] = [];
  private active: Promise<void> | null = null;
  private failure: unknown;
  private sequence: number;
  private readonly limit: number;
  private readonly send: (frame: PendingFrame, signal: AbortSignal) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  private readonly settleTimeoutMs: number;
  private readonly onRecovering: ((recovering: boolean) => void) | undefined;
  private readonly concurrency: number;
  private readonly adaptiveBatch: boolean;
  private readonly frameBytes: number;
  private pending: { startedAt: number; chunks: ArrayBuffer[]; bytes: number; discontinuity: boolean } | null = null;
  private rttMs = 0;
  private retrying = false;
  private attempts = 0;
  /** 积压到上限时丢过帧：下一帧标为不连续，缺口会如实落在时间轴上。 */
  private overflowed = false;

  constructor(sequence: number, limit: number, send: UploadQueue['send'], onError: UploadQueue['onError'],
    settleTimeoutMs = 7_000, onRecovering?: (recovering: boolean) => void, options: UploadQueueOptions = {}) {
    this.sequence = sequence;
    this.limit = limit;
    this.send = send;
    this.onError = onError;
    this.settleTimeoutMs = settleTimeoutMs;
    this.onRecovering = onRecovering;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.adaptiveBatch = options.adaptiveBatch === true;
    this.frameBytes = options.frameBytes ?? 3_200;
  }

  /** 目标批大小：RTT 越大聚合越多（1~3 帧，即 100~300ms），减少高延迟链路上的往返次数。 */
  private batchTargetBytes() {
    if (!this.adaptiveBatch) return this.frameBytes;
    const frames = Math.max(1, Math.min(3, Math.round(this.rttMs / 100)));
    return frames * this.frameBytes;
  }

  push(bytes: ArrayBuffer, startedAt: number, discontinuity = false) {
    if (this.abort.signal.aborted || this.failure) return;
    if (this.frames.length + (this.pending ? 1 : 0) >= this.limit) {
      // 网络长时间断开时队列会顶到上限：丢这一帧，不要让整条录音/字幕因此结束。
      // 下一帧带不连续标记，服务端照实记缺口，恢复后继续采。
      this.overflowed = true;
      return;
    }
    const gap = discontinuity || this.overflowed;
    this.overflowed = false;
    if (!this.adaptiveBatch) {
      this.frames.push({ bytes, startedAt, sequence: this.sequence++, discontinuity: gap });
      this.active ??= this.drain();
      return;
    }
    // 不连续必须落在批首：先把之前的批收尾，再开新批。
    if (gap && this.pending) this.flushPending();
    if (!this.pending) {
      this.pending = { startedAt, chunks: [bytes], bytes: bytes.byteLength, discontinuity: gap };
    } else {
      this.pending.chunks.push(bytes);
      this.pending.bytes += bytes.byteLength;
    }
    if (this.pending.bytes >= this.batchTargetBytes()) this.flushPending();
  }

  private flushPending() {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    let bytes: ArrayBuffer;
    if (pending.chunks.length === 1) bytes = pending.chunks[0]!;
    else {
      const merged = new Uint8Array(pending.bytes);
      let offset = 0;
      for (const chunk of pending.chunks) { merged.set(new Uint8Array(chunk), offset); offset += chunk.byteLength; }
      bytes = merged.buffer;
    }
    this.frames.push({ sequence: this.sequence++, startedAt: pending.startedAt, bytes, discontinuity: pending.discontinuity });
    this.active ??= this.drain();
  }

  private markRecovering(recovering: boolean) {
    if (this.retrying === recovering) return;
    this.retrying = recovering;
    this.onRecovering?.(recovering);
  }

  private fail(error: unknown) {
    if (this.abort.signal.aborted || this.failure) return;
    this.failure = error;
    queueMicrotask(() => { if (!this.abort.signal.aborted) this.onError(error); });
  }

  private async drain() {
    const signal = this.abort.signal;
    try {
      while (this.frames.length && !signal.aborted && !this.failure) {
        const batch = this.frames.slice(0, this.concurrency);
        const started = performance.now();
        try {
          await Promise.all(batch.map(frame => this.send(frame, signal)));
        } catch (error) {
          signal.throwIfAborted();
          // 业务类拒绝（权限、顺序、会议已结束）重试也救不回来，必须交回上层；
          // 网络中断、超时、5xx 一律继续等——演示期间断网几秒不该把整场录音判死。
          if (error instanceof MeetingRequestError && error.status < 500) throw error;
          this.markRecovering(true);
          const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(this.attempts, maximumRetryShift));
          this.attempts += 1;
          await pause(delay, signal);
          continue;
        }
        this.rttMs = performance.now() - started;
        this.attempts = 0;
        this.markRecovering(false);
        this.frames.splice(0, batch.length);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.active = null;
      this.markRecovering(false);
    }
  }

  async settle() {
    this.flushPending();
    if (this.active) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.active, new Promise<never>((_, reject) => {
          timer = globalThis.setTimeout(() => reject(new Error('音频尾段保存超时。')), this.settleTimeoutMs);
        })]);
      } finally {
        globalThis.clearTimeout(timer);
      }
    }
    if (this.failure) throw this.failure;
  }

  close() {
    this.abort.abort();
    this.frames.length = 0;
    this.pending = null;
    this.markRecovering(false);
  }
}
