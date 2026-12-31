import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';

/**
 * 把长文本切成不超过单次合成上限的片段。
 * 优先在句号/逗号处收尾，避免在短语中间硬切造成机械断句；只有超长单句才降级到边界切分。
 */
export function splitSpeech(text: string, limit = agentVoiceLimits.maxSpeechLength): string[] {
  const clean = text.replace(/\s+/gu, ' ').trim();
  if (!clean) return [];
  // 保留标点与尾随空格，保证分片拼接后与原文一致。
  const clauses = clean.match(/[^。！？!?；;，,]+[。！？!?；;，,]*\s*/gu) ?? [clean];
  const parts: string[] = [];
  let buffer = '';
  const length = (value: string) => Array.from(value).length;
  const push = () => {
    if (buffer.replace(/\s/gu, '')) parts.push(buffer);
    buffer = '';
  };
  for (const clause of clauses) {
    let rest = clause;
    while (length(rest) > limit) {
      if (buffer) push();
      const chars = Array.from(rest);
      let cut = limit;
      // 只在前半段之后找自然边界，避免产出过短碎片。
      for (let index = Math.min(limit, chars.length) - 1; index >= Math.floor(limit / 2); index--) {
        if (/[。！？!?；;，,\s]/u.test(chars[index])) { cut = index + 1; break; }
      }
      const head = chars.slice(0, cut).join('');
      buffer = head;
      rest = chars.slice(cut).join('');
      if (/[。！？!?；;，,]$/u.test(head.trimEnd())) push();
    }
    if (length(buffer + rest) > limit) push();
    buffer += rest;
  }
  push();
  return parts;
}

type WaveChunks = { header: Buffer; format: Buffer; data: Buffer };

function parseWave(wav: Buffer): WaveChunks {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('INVALID_WAVE');
  }
  let format: Buffer | undefined;
  let data: Buffer | undefined;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > wav.length) break;
    if (id === 'fmt ' && !format) format = wav.subarray(start, end);
    if (id === 'data') { data = wav.subarray(start, end); break; }
    offset = end + (size % 2);
  }
  if (!format || !data) throw new Error('INVALID_WAVE');
  const header = wav.subarray(0, 12);
  return { header, format, data };
}

/** 把同源同格式的多个 PCM WAV 合并成一段，避免前端管理片段队列。 */
export function mergeWaves(waves: Buffer[]): Buffer {
  if (!waves.length) throw new Error('NO_WAVES');
  const parsed = waves.map(parseWave);
  const format = parsed[0].format;
  const dataLength = parsed.reduce((sum, chunk) => sum + chunk.data.length, 0);
  const fmtChunk = Buffer.alloc(8 + format.length);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(format.length, 4);
  format.copy(fmtChunk, 8);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(dataLength, 4);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + fmtChunk.length + dataHeader.length + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  return Buffer.concat([header, fmtChunk, dataHeader, ...parsed.map(chunk => chunk.data)]);
}
