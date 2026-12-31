import { useLayoutEffect, useState } from 'react';
import type { AgentVoiceState } from '../../contracts/agent-voice.ts';
import { openRecordingCapture, recordingCaptureError } from '../meeting/recording-capture.ts';
import { AgentVoiceSession, idleVoice, type AgentVoiceMode, type AgentVoiceServices } from './agent-voice-session.ts';

const sessionsPath = '/api/agent/voice/sessions';
const sessionPath = (id: string) => `${sessionsPath}/${encodeURIComponent(id)}`;

function jsonPost(body: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

async function request(path: string, options: RequestInit, timeout: number, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(path, {
    cache: 'no-store', mode: 'same-origin', redirect: 'error', ...options,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (response.ok) return response;
  const error = await response.json().catch(() => null);
  throw new Error(typeof error?.message === 'string' ? error.message : '语音请求失败，请重试。');
}

async function readState(response: Response): Promise<AgentVoiceState> {
  const state = await response.json().catch(() => null);
  if (!state) throw new Error('语音识别回执无效，请重新开启语音。');
  return state;
}

const services: AgentVoiceServices = {
  async capture(signal, onFrame, onInterrupted) {
    try {
      return await openRecordingCapture(signal, null, ({ bytes }) => onFrame(bytes), onInterrupted);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(recordingCaptureError(error));
    }
  },
  async open(id, signal) {
    return readState(await request(sessionsPath, jsonPost({ id }), 50_000, signal));
  },
  async append(id, sequence, bytes, signal) {
    return readState(await request(`${sessionPath(id)}/frames/${sequence}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    }, 6_500, signal));
  },
  async remove(id) {
    await request(sessionPath(id), { method: 'DELETE', keepalive: true }, 6_500);
  },
  async speech(id, text, signal) {
    const response = await request(`${sessionPath(id)}/speech`, jsonPost({ text }), 20_000, signal);
    if (response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'audio/wav') {
      throw new Error('本机语音格式无效，文字回复仍可查看。');
    }
    return response.arrayBuffer();
  },
  async speak(text, signal) {
    // 云端沙箱无本机 TTS；只有在云端才用浏览器原生语音朗读。
    if (!(await isCloudMode())) throw unsupportedBrowserSpeech();
    await speakWithBrowser(text, signal);
  },
};

class UnsupportedBrowserSpeechError extends Error {
  constructor() { super('浏览器语音不可用'); this.name = 'UnsupportedBrowserSpeech'; }
}
function unsupportedBrowserSpeech() { return new UnsupportedBrowserSpeechError(); }

let cloudModePromise: Promise<boolean> | undefined;
function isCloudMode(): Promise<boolean> {
  cloudModePromise ??= fetch('/api/auth/session', { cache: 'no-store' })
    .then(response => response.ok ? response.json() as Promise<{ cloudMode?: boolean }> : null)
    .then(state => state?.cloudMode === true)
    .catch(() => false);
  return cloudModePromise;
}

function speakWithBrowser(text: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') { reject(unsupportedBrowserSpeech()); return; }
    if (signal.aborted) { resolve(); return; }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = 'zh-CN';
    utterance.rate = 1;
    const finish = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); synth.cancel(); resolve(); };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      utterance.onend = null;
      utterance.onerror = null;
    };
    utterance.onend = finish;
    utterance.onerror = () => { cleanup(); reject(new Error('浏览器语音播报失败，文字回复仍可查看。')); };
    signal.addEventListener('abort', onAbort, { once: true });
    // Chrome 长时间挂起后会丢失语音队列，取消一次可恢复。
    synth.cancel();
    synth.speak(utterance);
  });
}

// 语音指令互斥：同一页面同一时间只允许一条语音指令（课件翻页 / 鲁宝宝回答等），
// 避免多个指令共用同一个本机语音会话而互相串话。
const activeVoiceOwners = new Set<symbol>();
const voiceOwnerListeners = new Set<() => void>();
function setVoiceOwnerActive(owner: symbol, active: boolean) {
  if (active === activeVoiceOwners.has(owner)) return;
  if (active) activeVoiceOwners.add(owner); else activeVoiceOwners.delete(owner);
  for (const listener of voiceOwnerListeners) listener();
}
function useOtherVoiceActive(owner: symbol): boolean {
  const [other, setOther] = useState(false);
  useLayoutEffect(() => {
    const update = () => {
      let next = false;
      for (const entry of activeVoiceOwners) if (entry !== owner) { next = true; break; }
      setOther(next);
    };
    voiceOwnerListeners.add(update);
    update();
    return () => { voiceOwnerListeners.delete(update); };
  }, [owner]);
  return other;
}

function useVoiceCapture(scopeKey: string, mode: AgentVoiceMode) {
  const [view, setView] = useState(idleVoice);
  const [controller] = useState(() => new AgentVoiceSession(services, mode, setView));
  const [owner] = useState(() => Symbol('voice-command'));

  useLayoutEffect(() => { controller.setMode(mode); }, [controller, mode]);
  useLayoutEffect(() => {
    const pageHide = () => controller.close();
    controller.close();
    window.addEventListener('pagehide', pageHide);
    return () => {
      window.removeEventListener('pagehide', pageHide);
      controller.close(false);
    };
  }, [controller, scopeKey]);
  const active = view.state !== 'idle';
  useLayoutEffect(() => {
    setVoiceOwnerActive(owner, active);
    return () => setVoiceOwnerActive(owner, false);
  }, [owner, active]);
  const otherActive = useOtherVoiceActive(owner);

  return { view, controller, otherActive };
}

export function useVoiceCommandCapture({ scopeKey, onFinal, commandLabel }: {
  scopeKey: string; onFinal: (text: string) => void; commandLabel?: string;
}) {
  const { view, controller, otherActive } = useVoiceCapture(scopeKey, { kind: 'command', onFinal, commandLabel });
  return { ...view, otherActive, start: () => controller.start(), close: () => controller.close() };
}
