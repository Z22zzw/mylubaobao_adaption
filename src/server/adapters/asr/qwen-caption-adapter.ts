import { randomUUID } from 'node:crypto';
import { captionLimits } from '../../../contracts/captions.ts';
import { recordingLimits } from '../../../contracts/recording.ts';
import { fixedPrefixLength, type CaptionWord, type NativeCaptionResult, type NativeCaptionSession } from './native-caption-adapter.ts';

const endpoint = 'wss://maas.qianwenaiapi.com/api-ws/v1/inference';
const model = 'qwen-audio-3.1-asr-flash-streaming';
// 云端公网链路抖动远大于本机进程通信，放宽这几道超时以免误判中断。
const startupTimeoutMs = 20_000;
const finishTimeoutMs = 15_000;
const maxEventLength = 512 * 1_024;
// 公网 wss 背压更常见：允许 4 秒抖动量的待发音频排队，仍设上限。
// 这里刻意与「缺口容忍上限」脱钩：断网几分钟不该把几 MB 音频堆在内存里，
// 撑不住时让识别器重建、由服务端的缺口机制如实记录。
const maxBufferedBytes = 4 * 5_000 / captionLimits.frameMs * captionLimits.maxFrameBytes
  + 4 * recordingLimits.maxChunkBytes;

const errorMessages = {
  connection: '千问云端字幕连接失败，请检查网络和 API Key。',
  recognition: '千问云端字幕任务失败，请检查模型权限后重试。',
  protocol: '千问云端字幕返回了无效的识别结果。',
  audio: '无法向千问云端字幕发送音频。',
  'startup-timeout': '启动千问云端字幕超时。',
  'finish-timeout': '千问云端字幕尾段等待定稿超时。',
  closed: '千问云端字幕已关闭。',
} as const;

export class QwenCaptionError extends Error {
  readonly code: keyof typeof errorMessages;

  constructor(code: keyof typeof errorMessages) {
    super(errorMessages[code]);
    this.code = code;
  }
}

type CloudWord = {
  text?: unknown; begin_time?: unknown; end_time?: unknown;
  fixed?: unknown; punctuation?: unknown; speaker_id?: unknown;
};

type CloudEvent = {
  header?: { event?: unknown; task_id?: unknown };
  payload?: { output?: { sentence?: {
    heartbeat?: unknown; sentence_end?: unknown; text?: unknown; begin_time?: unknown; end_time?: unknown;
    sentence_id?: unknown; words?: unknown;
  } } };
};

type SentenceDetail = Pick<NativeCaptionResult, 'sentenceId' | 'words' | 'stablePrefixLen'>;

/**
 * 解析词级明细。字段不合规时返回 undefined 而不是抛错：
 * 词级信息是「增强项」，缺它也必须能出字幕，不能因此中断识别。
 */
function readWords(value: unknown): CaptionWord[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const words: CaptionWord[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') return undefined;
    const { text, begin_time: beginMs, end_time: endMs, fixed, punctuation, speaker_id: speakerId } = item as CloudWord;
    if (typeof text !== 'string') return undefined;
    words.push({
      text,
      beginMs: typeof beginMs === 'number' && Number.isSafeInteger(beginMs) && beginMs >= 0 ? beginMs : 0,
      endMs: typeof endMs === 'number' && Number.isSafeInteger(endMs) && endMs >= 0 ? endMs : 0,
      fixed: fixed === true,
      punctuation: typeof punctuation === 'string' ? punctuation : '',
      speakerId: typeof speakerId === 'string' ? speakerId : null,
    });
  }
  return words;
}

/**
 * 从 sentence 节点提取词级明细。
 *
 * 关键防护：只有词序列能无损拼回正文时，词级偏移才可信。一旦拼不回，
 * 稳定前缀就会指向错位字符，把本该可改的文本锁死——宁可退化为「未声明」。
 */
function readSentenceDetail(
  sentence: { sentence_id?: unknown; words?: unknown } | undefined,
  text: string,
): SentenceDetail {
  const rawId = sentence?.sentence_id;
  const sentenceId = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? rawId : undefined;
  const words = readWords(sentence?.words);
  if (!words) return { sentenceId };
  // punctuation 挂在词尾：拼回正文必须带上，否则偏移会逐词漂移。
  const aligned = words.map(word => word.text + word.punctuation).join('') === text;
  return { sentenceId, words, stablePrefixLen: aligned ? fixedPrefixLength(words) : 0 };
}

type Socket = EventTarget & Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send' | 'close'>;
type ConnectOptions = { headers: { Authorization: string } };
type Connect = (url: string, options: ConnectOptions) => Socket;
// Node 24 accepts handshake headers; the project's DOM constructor type omits them.
const NodeWebSocket = WebSocket as typeof WebSocket & { new (url: string, options: ConnectOptions): Socket };

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, decline) => { resolve = accept; reject = decline; });
  return { resolve, reject, promise };
}

export function createQwenCaptionOpener(connect: Connect = (url, options) => new NodeWebSocket(url, options)) {
  return async function openQwenCaption(
    { apiKey }: { apiKey: string },
    onResult: (result: NativeCaptionResult) => void,
    onError: (error: Error) => void,
    signal?: AbortSignal,
  ): Promise<NativeCaptionSession> {
    if (signal?.aborted) throw new QwenCaptionError('closed');
    let socket: Socket;
    try {
      socket = connect(endpoint, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch {
      throw new QwenCaptionError('connection');
    }
    const taskId = randomUUID();
    const started = deferred();
    let ending: ReturnType<typeof deferred> | undefined;
    let finishTimer: ReturnType<typeof setTimeout> | undefined;
    let phase: 'connecting' | 'starting' | 'streaming' | 'finishing' | 'closed' = 'connecting';
    let failure: QwenCaptionError | undefined;
    const startupTimer = setTimeout(() => fail('startup-timeout'), startupTimeoutMs);
    startupTimer.unref();

    function shutDown() {
      phase = 'closed';
      clearTimeout(startupTimer);
      clearTimeout(finishTimer);
      signal?.removeEventListener('abort', cancel);
      socket.removeEventListener('open', run);
      socket.removeEventListener('message', receive);
      socket.removeEventListener('error', interrupted);
      socket.removeEventListener('close', interrupted);
      try { socket.close(); } catch { /* No more application data can be sent. */ }
    }

    function fail(code: QwenCaptionError['code']) {
      const error = new QwenCaptionError(code);
      if (phase === 'closed') return failure ?? error;
      const opening = phase === 'connecting' || phase === 'starting';
      failure = error;
      shutDown();
      if (opening) started.reject(error);
      else ending?.reject(error);
      if (!opening && code !== 'closed') {
        try { onError(error); } catch { /* The failed socket is already closing. */ }
      }
      return error;
    }

    function cancel() { fail('closed'); }
    function interrupted() { fail('connection'); }

    function send(data: string | Uint8Array) {
      if (socket.readyState !== WebSocket.OPEN) throw fail('connection');
      const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
      if (socket.bufferedAmount + size > maxBufferedBytes) throw fail('audio');
      try { socket.send(data); } catch { throw fail('connection'); }
    }

    function sendControl(action: 'run-task' | 'finish-task', payload: object) {
      send(JSON.stringify({ header: { action, task_id: taskId, streaming: 'duplex' }, payload }));
    }

    function run() {
      phase = 'starting';
      try {
        sendControl('run-task', {
          task_group: 'audio', task: 'asr', function: 'recognition', model,
          parameters: { format: 'pcm', sample_rate: captionLimits.sampleRate },
          input: {},
        });
      } catch { fail('connection'); }
    }

    function receive(event: Event) {
      try {
        const data = (event as MessageEvent<unknown>).data;
        if (typeof data !== 'string' || data.length > maxEventLength) throw new QwenCaptionError('protocol');
        const message = JSON.parse(data) as CloudEvent | null;
        if (message?.header?.task_id !== taskId) throw new QwenCaptionError('protocol');
        switch (message.header.event) {
          case 'task-started':
            if (phase !== 'starting') throw new QwenCaptionError('protocol');
            phase = 'streaming';
            clearTimeout(startupTimer);
            started.resolve();
            break;
          case 'result-generated': {
            if (phase !== 'streaming' && phase !== 'finishing') throw new QwenCaptionError('protocol');
            const sentence = message.payload?.output?.sentence;
            if (sentence?.heartbeat === true) break;
            const { text, begin_time: startMs, end_time: endMs } = sentence ?? {};
            if (typeof text !== 'string' || !text.trim()) break;
            if (typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs < 0) throw new QwenCaptionError('protocol');
            const final = sentence?.sentence_end === true;
            const detail = readSentenceDetail(sentence, text);
            // 中间结果常无 end_time；定稿才要求完整时间戳。partial 的 endMs 仅占据字段，不落库。
            if (final) {
              if (typeof endMs !== 'number' || !Number.isSafeInteger(endMs) || endMs <= startMs) throw new QwenCaptionError('protocol');
              onResult({ text, startMs, endMs, final: true, ...detail });
            } else {
              onResult({ text, startMs, endMs: startMs, final: false, ...detail });
            }
            break;
          }
          case 'task-finished':
            if (phase !== 'finishing' || !ending) throw new QwenCaptionError('protocol');
            shutDown();
            ending.resolve();
            break;
          case 'task-failed':
            fail('recognition');
            break;
        }
      } catch { fail('protocol'); }
    }

    socket.addEventListener('open', run, { once: true });
    socket.addEventListener('message', receive);
    socket.addEventListener('error', interrupted);
    socket.addEventListener('close', interrupted);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    await started.promise;
    if (failure) throw failure;

    return {
      async write(pcm) {
        if (phase !== 'streaming') throw failure ?? new QwenCaptionError('closed');
        if (pcm.byteLength > recordingLimits.maxChunkBytes || pcm.byteLength % recordingLimits.bytesPerSample !== 0) {
          throw new QwenCaptionError('audio');
        }
        for (let offset = 0; offset < pcm.byteLength; offset += captionLimits.maxFrameBytes) {
          send(pcm.subarray(offset, offset + captionLimits.maxFrameBytes));
        }
      },
      finish() {
        if (ending) return ending.promise;
        if (phase !== 'streaming') return Promise.reject(failure ?? new QwenCaptionError('closed'));
        phase = 'finishing';
        ending = deferred();
        finishTimer = setTimeout(() => fail('finish-timeout'), finishTimeoutMs);
        finishTimer.unref();
        try { sendControl('finish-task', { input: {} }); } catch { fail('connection'); }
        return ending.promise;
      },
      close: cancel,
    };
  };
}

export const openQwenCaption = createQwenCaptionOpener();
