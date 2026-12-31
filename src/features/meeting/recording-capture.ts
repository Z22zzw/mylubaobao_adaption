import { recordingLimits } from '../../contracts/recording.ts';
import workletUrl from './recording-worklet.ts?worker&url';
import type { RecordingFrame } from './recording-worklet.ts';

export interface RecordingCapture {
  readonly context: AudioContext;
  isInputStalled: () => boolean;
  flush: () => Promise<void>;
  close: (flush: boolean) => Promise<void>;
}

export type RecordingDevice = { id: string; label: string };

function abortable<T>(promise: Promise<T>, signal: AbortSignal, discard?: (value: T) => void) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(value => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discard?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

function stopTracks(stream: MediaStream) {
  stream.getTracks().forEach(track => track.stop());
}

/**
 * 采集用的 AudioContext 不应占用扬声器：绑到真实输出设备意味着「换输出就换掉了采样管线」。
 * Chrome 支持 sinkId: none（渲染到空设备），旧版本忽略该选项，退回默认输出即可。
 */
function openCaptureContext(): AudioContext {
  try {
    return new AudioContext({ latencyHint: 'interactive', sinkId: 'none' } as AudioContextOptions);
  } catch {
    return new AudioContext({ latencyHint: 'interactive' });
  }
}

function isSelectableInput(id: string) {
  return Boolean(id) && id !== 'default' && id !== 'communications';
}

function physicalInputs(devices: MediaDeviceInfo[]): RecordingDevice[] {
  const labels = new Map<string, string>();
  for (const { kind, deviceId, label } of devices) {
    if (kind === 'audioinput' && isSelectableInput(deviceId) && !labels.get(deviceId)) {
      labels.set(deviceId, label.trim());
    }
  }
  return Array.from(labels, ([id, label]) => ({ id, label }));
}

export async function listRecordingDevices(signal: AbortSignal, requestPermission: boolean): Promise<RecordingDevice[]> {
  const devices = navigator.mediaDevices;
  if (!window.isSecureContext || !devices?.enumerateDevices || !devices.getUserMedia) {
    throw new Error('当前浏览器无法读取麦克风列表，请在 Chrome 中打开本机地址。');
  }
  const enumerate = () => abortable(devices.enumerateDevices(), AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
  signal.throwIfAborted();
  let inputs = physicalInputs(await enumerate());
  signal.throwIfAborted();
  if (requestPermission && !inputs.some(({ label }) => label)) {
    const probe = await abortable(devices.getUserMedia({ audio: true, video: false }), signal, stopTracks);
    try {
      signal.throwIfAborted();
      inputs = physicalInputs(await enumerate());
    } finally {
      stopTracks(probe);
    }
  }
  signal.throwIfAborted();
  return inputs.map(({ id, label }, index) => ({ id, label: label || `麦克风 ${index + 1}` }));
}

export async function openRecordingCapture(
  signal: AbortSignal,
  deviceId: string | null,
  onFrame: (frame: Extract<RecordingFrame, { type: 'pcm' }>, captureStartedAt: number, gapMs: number) => void,
  onInterrupted: (reason: 'device' | 'processor') => void,
  trackTimeline = false,
): Promise<RecordingCapture> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
    throw new Error('当前浏览器不支持本机录音，请在 Chrome 中打开本机地址。');
  }
  signal.throwIfAborted();
  if (deviceId !== null && !isSelectableInput(deviceId)) throw new DOMException('', 'NotFoundError');
  // 采集只需要输入。上下文如果绑到系统默认输出设备，投屏、插拔耳机、切换扬声器都会让
  // Chrome 重建输出管线，采样随之停摆——这正是「投屏就没有录音」的直接原因。
  // 优先申请无输出设备（sinkId: none），不支持该选项的浏览器退回默认输出。
  const context = openCaptureContext();
  let stream: MediaStream | undefined;
  try {
    stream = await abortable(navigator.mediaDevices.getUserMedia({
      audio: deviceId === null
        ? { channelCount: { ideal: 1 }, echoCancellation: true }
        : { channelCount: { ideal: 1 }, deviceId: { exact: deviceId } },
      video: false,
    }), signal, stopTracks);
    signal.throwIfAborted();
    const [track] = stream.getAudioTracks();
    if (!track || (deviceId !== null && track.getSettings().deviceId !== deviceId)) throw new DOMException('', 'NotFoundError');
    if (!context.audioWorklet) throw new Error('当前浏览器不支持音频采样。');
    const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    await abortable(context.audioWorklet.addModule(workletUrl), setupSignal);
    await abortable(context.resume(), setupSignal);
    signal.throwIfAborted();
    if (track.readyState !== 'live' || track.muted) throw new DOMException('', 'NotFoundError');

    const input = context.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(context, 'meeting-recording', {
      channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1,
      processorOptions: { trackTimeline },
    });
    const activeStream = stream;
    let closing: Promise<void> | null = null;
    let pendingFlush: { resolve: () => void; reject: (error: Error) => void } | undefined;
    let flushTask: Promise<void> | undefined;
    let processorError: Error | undefined;
    let interrupted = false;
    let inputStalled = false;
    let framesSeen = 0;
    let pullFallback: number | undefined;
    let stallTimer: number | undefined;
    // 设备「暂时不可用」与「真的拔掉」必须分开：macOS/Chrome 在切换输入设备、蓝牙重连、
    // 系统级静音、降噪抢占时会发 track mute，几秒后自动 unmute，采样其实没断。
    // 给 mute 一个恢复窗口，窗口内回到 unmute 就继续录，超时才按断开处理。
    const muteGraceMs = 2_500;
    const suspendGraceMs = recordingLimits.inputStallMs;
    let muteTimer: number | undefined;
    let suspendTimer: number | undefined;
    const clearMuteTimer = () => { window.clearTimeout(muteTimer); muteTimer = undefined; };
    const clearSuspendTimer = () => { window.clearTimeout(suspendTimer); suspendTimer = undefined; };
    let nextOffset = 0;
    const captureStartedAt = Date.now();
    const interrupt = (reason: 'device' | 'processor') => {
      if (interrupted) return;
      interrupted = true;
      window.clearTimeout(stallTimer);
      clearMuteTimer();
      clearSuspendTimer();
      if (!closing) onInterrupted(reason);
    };
    const watchInput = () => {
      if (!trackTimeline || closing || interrupted) return;
      window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => interrupt('processor'), recordingLimits.inputStallMs);
    };
    const onDeviceInterrupted = () => interrupt('device');
    // mute 只是「暂时采不到声」，先等它自己回来；轨道已 ended 才算真断开。
    const onDeviceMuted = () => {
      if (interrupted || closing) return;
      if (track.readyState !== 'live') { interrupt('device'); return; }
      if (muteTimer !== undefined) return;
      void context.resume().catch(() => {});
      muteTimer = window.setTimeout(() => {
        muteTimer = undefined;
        if (!closing && !interrupted) interrupt('device');
      }, muteGraceMs);
    };
    const onDeviceUnmuted = () => {
      if (muteTimer === undefined) return;
      clearMuteTimer();
      if (closing || interrupted || track.readyState !== 'live') return;
      void context.resume().catch(() => {});
      watchInput();
    };
    // 系统挂起（切后台、睡眠唤醒、蓝牙切换）会把 AudioContext 打回 suspended，
    // 此时先尝试自动恢复，长时间起不来才按采样中断处理。
    const onContextState = () => {
      if (closing || interrupted) return;
      if (context.state === 'running') { clearSuspendTimer(); watchInput(); return; }
      void context.resume().catch(() => {});
      if (suspendTimer !== undefined) return;
      suspendTimer = window.setTimeout(() => {
        suspendTimer = undefined;
        if (!closing && !interrupted && context.state !== 'running') interrupt('processor');
      }, suspendGraceMs);
    };
    const onProcessorError = () => {
      processorError ??= new Error('音频处理已中断，部分录音尾段可能未保存。');
      pendingFlush?.reject(processorError);
      interrupt('processor');
    };
    track.addEventListener('ended', onDeviceInterrupted);
    track.addEventListener('mute', onDeviceMuted);
    track.addEventListener('unmute', onDeviceUnmuted);
    context.addEventListener('statechange', onContextState);
    worklet.addEventListener('processorerror', onProcessorError);
    worklet.port.onmessage = (event: MessageEvent<RecordingFrame>) => {
      const frame = event.data;
      if (frame.type === 'flushed') {
        inputStalled = frame.inputStalled;
        pendingFlush?.resolve();
      } else if (frame.type === 'pcm') {
        framesSeen += 1;
        if (pullFallback !== undefined) { window.clearTimeout(pullFallback); pullFallback = undefined; }
        worklet.port.postMessage('accepted');
        const gapMs = (frame.offset - nextOffset) * 1_000 / recordingLimits.sampleRate;
        if (trackTimeline && (gapMs >= recordingLimits.inputStallMs || (interrupted && gapMs > 0))) {
          interrupt('processor');
          return;
        }
        nextOffset = frame.offset + frame.bytes.byteLength / recordingLimits.bytesPerSample;
        inputStalled = false;
        watchInput();
        onFrame(frame, captureStartedAt, gapMs);
      } else onProcessorError();
    };
    // 驱动 worklet 需要一个下游汇聚点，但不能是扬声器。MediaStream 汇聚点同样会把
    // 渲染管线拉起来，却不绑定任何硬件输出设备，投屏与切换输出设备都不再打断采样。
    const keepAlive = context.createMediaStreamDestination();
    worklet.connect(keepAlive);
    input.connect(worklet);
    // 兜底：若 2 秒内一帧都没出来，说明这条汇聚点没能把渲染管线拉起来，
    // 退回连接 destination 保证照常出帧。宁可回到旧行为，也不能整场没声音。
    pullFallback = window.setTimeout(() => {
      pullFallback = undefined;
      if (closing || interrupted || framesSeen > 0) return;
      try { worklet.connect(context.destination); } catch { /* 已关闭 */ }
    }, 2_000);
    watchInput();

    async function requestFlush(command: 'flush' | 'finish') {
      if (processorError) throw processorError;
      try {
        await abortable(new Promise<void>((resolve, reject) => {
          pendingFlush = { resolve, reject };
          worklet.port.postMessage(command);
        }), AbortSignal.timeout(1_000));
      } finally {
        pendingFlush = undefined;
      }
    }

    return {
      context,
      isInputStalled: () => trackTimeline && (interrupted || inputStalled || (!closing && context.state !== 'running')),
      flush() {
        if (closing) return closing;
        return flushTask ??= requestFlush('flush').finally(() => { flushTask = undefined; });
      },
      close(flush) {
        if (closing) return closing;
        window.clearTimeout(stallTimer);
        window.clearTimeout(pullFallback);
        pullFallback = undefined;
        clearMuteTimer();
        clearSuspendTimer();
        closing = (async () => {
          track.removeEventListener('ended', onDeviceInterrupted);
          track.removeEventListener('mute', onDeviceMuted);
          track.removeEventListener('unmute', onDeviceUnmuted);
          context.removeEventListener('statechange', onContextState);
          try {
            if (flush) {
              // Leave the worklet connected so it can send the accumulated samples before its ack.
              await flushTask;
              await requestFlush('finish');
            }
          } finally {
            input.disconnect();
            stopTracks(activeStream);
            pendingFlush?.reject(new Error('录音采样已关闭。'));
            worklet.removeEventListener('processorerror', onProcessorError);
            worklet.port.close();
            worklet.disconnect();
            keepAlive.disconnect();
            stopTracks(keepAlive.stream);
            void context.close().catch(() => {});
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    if (stream) stopTracks(stream);
    void context.close().catch(() => {});
    throw error;
  }
}

export function recordingCaptureError(error: unknown) {
  if (error instanceof Error && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')) {
    return '麦克风不可用，请重新连接或选择其他麦克风。';
  }
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return '麦克风权限未开启，请在浏览器中允许后重试。';
    if (error.name === 'NotReadableError' || error.name === 'AbortError') return '无法读取麦克风，请检查设备是否被占用。';
    if (error.name === 'TimeoutError') return '麦克风准备超时，请保持页面打开后重试。';
    return '无法启动麦克风，请检查浏览器和音频输入设备。';
  }
  return error instanceof Error ? error.message : '无法启动本机录音。';
}
