import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';

/** Token Plan 语音合成失败；由语音路由映射为可操作文案。 */
export class TokenPlanSpeechError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) { super(message); this.statusCode = statusCode; }
}

function validWave(bytes: Buffer) {
  return bytes.length > 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
}

/**
 * 用 Token Plan 的 SpeechSynthesizer 合成语音。
 * 请求返回音频 URL（有有效期），下载后以 Buffer 返回；路由层按 audio/wav 输出。
 * 只对 sk-sp- Key 可用；本机与按量模式仍使用婷婷语音。
 */
export async function synthesizeTokenPlan(text: string, apiKey: string, signal: AbortSignal): Promise<Buffer> {
  const phrase = text.trim();
  if (!phrase || Array.from(phrase).length > agentVoiceLimits.maxSpeechLength) {
    throw new TokenPlanSpeechError(400, '语音文本长度无效。');
  }
  const { endpoint, model, voice, format, sampleRate } = aiCapabilities.tts;
  let audioUrl: string;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, input: { text: phrase, voice, format, sample_rate: sampleRate } }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) throw new TokenPlanSpeechError(502, `语音合成服务返回 ${response.status}。`);
    const payload = await response.json() as { output?: { audio?: { url?: string } } };
    audioUrl = payload.output?.audio?.url ?? '';
    if (!/^https:\/\//.test(audioUrl)) throw new TokenPlanSpeechError(502, '语音合成未返回可下载的音频地址。');
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof TokenPlanSpeechError) throw error;
    throw new TokenPlanSpeechError(503, '无法连接语音合成服务，请检查网络与额度后重试。');
  }
  try {
    const response = await fetch(audioUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
    if (!response.ok) throw new TokenPlanSpeechError(502, '下载合成语音失败。');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!validWave(bytes)) throw new TokenPlanSpeechError(502, '合成语音格式无效。');
    return bytes;
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof TokenPlanSpeechError) throw error;
    throw new TokenPlanSpeechError(503, '下载合成语音超时，请重试。');
  }
}
