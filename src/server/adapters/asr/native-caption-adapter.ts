import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordingLimits } from '../../../contracts/recording.ts';

/**
 * 词级识别明细。只有部分厂商提供；缺省时上层必须能退回纯文本路径。
 *
 * 实测（千问 qwen-audio-3.1-asr-flash-streaming）：字段为
 * `text / begin_time / end_time / fixed / punctuation / speaker_id`，
 * **不含 confidence 与 nbest**——所以「按词置信度触发主动确认」这条路在该厂商上不成立。
 */
export interface CaptionWord {
  text: string;
  beginMs: number;
  endMs: number;
  /** 厂商声明该词已锁定、后续 partial 不会再改写它。这是稳定前缀的权威来源。 */
  fixed: boolean;
  /** 挂在词尾的标点（「，」「。」等），空串表示无。拼回正文时必须带上。 */
  punctuation: string;
  speakerId: string | null;
}

export type NativeCaptionResult = {
  text: string;
  startMs: number;
  endMs: number;
  final: boolean;
  /** 厂商句子编号，跨 partial 稳定，用于精确关联同一句。 */
  sentenceId?: number;
  /** 词级明细，厂商不提供时缺省。 */
  words?: readonly CaptionWord[];
  /**
   * 由词级 fixed 标记推出的稳定前缀字符数：从头开始「连续 fixed」的最长前缀。
   * 0 表示厂商未声明，调用方应回退到按窗口推断。
   */
  stablePrefixLen?: number;
};

/**
 * 从词级明细计算连续稳定前缀的字符数。
 *
 * 只取「从头开始连续 fixed」的部分：中间若出现未锁定词就截断，
 * 否则会把尚未确定的中段一并锁死，反而阻止后续纠错。
 */
export function fixedPrefixLength(words: readonly CaptionWord[] | undefined): number {
  if (!words?.length) return 0;
  let length = 0;
  for (const word of words) {
    if (!word.fixed) break;
    // 用 UTF-16 单元计数，与 AcousticOverwriter 的字符索引口径保持一致。
    length += (word.text + word.punctuation).length;
  }
  return length;
}

export interface NativeCaptionSession {
  write(pcm: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  close(): void;
  /** 是否仍有待识别音频或在途请求（分块识别用于「识别中」轻状态，可选）。 */
  pending?(): boolean;
}

const swiftSource = fileURLToPath(new URL('./live-caption.swift', import.meta.url));
const buildTimeoutMs = 32_000;
const startupTimeoutMs = 12_000;
const writeTimeoutMs = 3_000;
const finishTimeoutMs = 8_000;
const maxLineBytes = 64 * 1024;
const sandboxProfile = '(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

function deadline<T>(work: Promise<T>, milliseconds: number, expire: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(expire()), milliseconds); });
  return Promise.race([work, timedOut]).finally(() => clearTimeout(timer));
}

function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

function stopProcess(child: ChildProcess) {
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    // Swift compilation can spawn child processes of its own.
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The process may have exited already. */ }
  }
}

function buildCommand(command: string, args: string[], signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    const abort = () => stopProcess(child);
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error('本机 Swift 工具不可用。'));
      else resolve();
    });
  });
}

function nativeError(code: unknown): Error {
  switch (code) {
    case 'assets': return new Error('本机普通话识别资源尚未安装或不可用，请检查 macOS 语音资源。');
    case 'unavailable': return new Error('当前 Mac 不支持本机实时字幕。');
    case 'format': return new Error('本机识别器不支持当前录音格式。');
    case 'input': return new Error('本机字幕收到不完整的录音样本。');
    default: return new Error('本机实时字幕识别中断。');
  }
}

function readResult(value: unknown): NativeCaptionResult {
  if (value === null || typeof value !== 'object') throw nativeError('protocol');
  const { text, startMs, endMs, final } = value as Partial<NativeCaptionResult>;
  if (typeof text !== 'string' || !text.trim() || typeof startMs !== 'number' || typeof endMs !== 'number' ||
      !Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || endMs <= startMs ||
      typeof final !== 'boolean') throw nativeError('protocol');
  return { text, startMs, endMs, final };
}

function openProcess(executable: string, onResult: (event: NativeCaptionResult) => void, onError: (error: Error) => void) {
  const child = spawn('/usr/bin/sandbox-exec', ['-p', sandboxProfile, executable], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const started = deferred<void>();
  const exited = deferred<void>();
  let ready = false;
  let done = false;
  let cancelled = false;
  let failure: Error | undefined;
  let remainder = Buffer.alloc(0);
  let pendingWrite: Promise<void> | undefined;
  let finishing: Promise<void> | undefined;
  const startup = setTimeout(() => fail(new Error('启动本机实时字幕超时。')), startupTimeoutMs);

  function fail(error: Error) {
    if (failure || cancelled) return;
    failure = error;
    clearTimeout(startup);
    stopProcess(child);
    if (ready) {
      try { onError(error); } catch { /* The subprocess is already closing. */ }
    } else started.reject(error);
  }

  function readLine(line: Buffer) {
    const message = JSON.parse(line.toString('utf8')) as { type: unknown; code?: unknown; result?: unknown };
    if (message?.type === 'error') {
      fail(nativeError(message.code));
    } else if (!ready && message?.type === 'ready') {
      ready = true;
      clearTimeout(startup);
      started.resolve();
    } else if (ready && !done && message?.type === 'result') {
      onResult(readResult(message.result));
    } else if (ready && !done && finishing && message?.type === 'done') {
      done = true;
    } else throw nativeError('protocol');
  }

  child.stdout.on('data', (chunk: Buffer) => {
    if (failure || cancelled) return;
    try {
      const bytes = Buffer.concat([remainder, chunk]);
      let offset = 0;
      for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, offset)) {
        if (end - offset > maxLineBytes) throw nativeError('protocol');
        readLine(bytes.subarray(offset, end));
        if (failure || cancelled) return;
        offset = end + 1;
      }
      if (bytes.length - offset > maxLineBytes) throw nativeError('protocol');
      remainder = Buffer.from(bytes.subarray(offset));
    } catch { fail(nativeError('protocol')); }
  });
  child.stdout.on('error', () => fail(nativeError('protocol')));
  child.stdin.on('error', () => fail(nativeError('input')));
  child.once('error', () => fail(new Error('无法启动本机实时字幕程序。')));
  child.once('close', (code) => {
    clearTimeout(startup);
    if (code !== 0 || !done || remainder.length) fail(nativeError('recognition'));
    exited.resolve();
  });

  function assertOpen() {
    if (failure) throw failure;
    if (cancelled) throw new Error('本机实时字幕已关闭。');
  }

  function failOnTimeout(message: string) {
    const error = new Error(message);
    fail(error);
    return error;
  }

  const session: NativeCaptionSession = {
    async write(pcm) {
      assertOpen();
      if (finishing || pendingWrite) throw new Error('本机字幕音频正在写入或收尾。');
      if (pcm.byteLength % recordingLimits.bytesPerSample !== 0 || pcm.byteLength > recordingLimits.maxChunkBytes) {
        throw nativeError('input');
      }
      if (!pcm.byteLength) return;
      const written = new Promise<void>((resolve, reject) => {
        child.stdin.write(Buffer.from(pcm), (error) => { if (error) reject(nativeError('input')); else resolve(); });
      });
      pendingWrite = deadline(written, writeTimeoutMs, () => failOnTimeout('向本机字幕写入录音超时。'));
      try { await pendingWrite; }
      catch (error) {
        const safe = error instanceof Error ? error : nativeError('input');
        fail(safe);
        throw safe;
      } finally { pendingWrite = undefined; }
    },
    finish() {
      finishing ??= deadline((async () => {
        assertOpen();
        await pendingWrite;
        assertOpen();
        child.stdin.end();
        await exited.promise;
        assertOpen();
      })(), finishTimeoutMs, () => failOnTimeout('本机字幕尾段等待定稿超时。'));
      return finishing;
    },
    close() {
      if (cancelled || done && child.exitCode !== null) return;
      cancelled = true;
      clearTimeout(startup);
      if (!ready) started.reject(new Error('本机实时字幕已关闭。'));
      stopProcess(child);
    },
  };
  return {
    session, ready: started.promise, exited: exited.promise,
    get stopping() { return cancelled || failure !== undefined || done; },
  };
}

export function createNativeCaptionAdapter() {
  const shutdown = new AbortController();
  let directory: string | undefined;
  let buildTask: Promise<string> | undefined;
  let active: ReturnType<typeof openProcess> | undefined;
  let opening: AbortSignal | undefined;
  let closing: Promise<void> | undefined;

  async function build() {
    // Darwin 25 is the kernel version shipped with macOS 26.
    if (process.platform !== 'darwin' || Number(release().split('.')[0]) < 25) {
      throw new Error('本机实时字幕需要 macOS 26 或更新版本。');
    }
    const buildSignal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(buildTimeoutMs)]);
    let temp: string | undefined;
    try {
      await buildCommand('/usr/bin/xcode-select', ['--print-path'], buildSignal);
      temp = await mkdtemp(join(tmpdir(), 'mylubaobao-live-caption-'));
      const executable = join(temp, 'mylubaobao-live-caption');
      await buildCommand('/usr/bin/xcrun', [
        '--sdk', 'macosx', 'swiftc', '-swift-version', '6', '-parse-as-library', '-O',
        '-module-cache-path', join(temp, 'module-cache'), swiftSource, '-o', executable,
      ], buildSignal);
      directory = temp;
      return executable;
    } catch {
      if (temp) await rm(temp, { recursive: true, force: true });
      if (shutdown.signal.aborted) throw new Error('本机实时字幕已关闭。');
      if (buildSignal.aborted) throw new Error('准备本机实时字幕程序超时。');
      throw new Error('本机 Swift 工具链不可用，请配置支持 macOS 26 的开发工具。');
    }
  }

  async function open(onResult: (event: NativeCaptionResult) => void, onError: (error: Error) => void,
    signal?: AbortSignal): Promise<NativeCaptionSession> {
    if (shutdown.signal.aborted) throw new Error('本机实时字幕已关闭。');
    const attempt = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
    attempt.throwIfAborted();
    if ((opening && !opening.aborted) || (active && !active.stopping)) {
      throw new Error('本机已有实时字幕正在运行。');
    }
    opening = attempt;
    let child: ReturnType<typeof openProcess> | undefined;
    const cancelStartup = () => child?.session.close();
    attempt.addEventListener('abort', cancelStartup, { once: true });
    try {
      // A cancelled caller releases its wait. A later caller can use the same compile.
      buildTask ??= build().catch((error) => { buildTask = undefined; throw error; });
      const executable = await waitFor(buildTask, attempt);
      if (active) await waitFor(active.exited, attempt);
      attempt.throwIfAborted();
      child = openProcess(executable, onResult, onError);
      active = child;
      void child.exited.then(() => { if (active === child) active = undefined; });
      await child.ready;
      attempt.throwIfAborted();
      return child.session;
    } catch (error) {
      attempt.throwIfAborted();
      throw error;
    } finally {
      attempt.removeEventListener('abort', cancelStartup);
      if (opening === attempt) opening = undefined;
    }
  }

  function close(): Promise<void> {
    if (closing) return closing;
    shutdown.abort();
    const child = active;
    child?.session.close();
    closing = (async () => {
      await buildTask?.catch(() => undefined);
      await child?.exited;
      if (directory) await rm(directory, { recursive: true, force: true });
    })();
    return closing;
  }

  return { open, close };
}
