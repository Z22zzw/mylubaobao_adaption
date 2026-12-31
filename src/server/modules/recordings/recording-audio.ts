import { addAbortSignal, Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { byteRange } from '../../byte-range.ts';
import { RecordingError, type createRecordingStore } from './recording-store.ts';

type AudioStore = Pick<ReturnType<typeof createRecordingStore>, 'archive' | 'wavParts'>;

function* waveRange(parts: Iterable<Buffer>, start: number, end: number) {
  let offset = 0;
  for (const part of parts) {
    const next = offset + part.length;
    if (next > start) yield part.subarray(Math.max(0, start - offset), Math.min(part.length, end + 1 - offset));
    if (next > end) return;
    offset = next;
  }
  throw new Error('录音数据在读取时已不可用。');
}

export function recordingAudio(store: AudioStore, meetingId: string, request: Pick<FastifyRequest, 'headers' | 'method'>,
  reply: FastifyReply, signal?: AbortSignal) {
  const size = store.archive(meetingId).byteLength;
  if (size === 0) throw new RecordingError(404, 'RECORDING_NOT_AVAILABLE', '本场没有已保存的录音。');
  const range = request.headers.range;
  const part = range === undefined ? undefined : byteRange(range, size);
  if (range !== undefined && !part) {
    reply.header('Content-Range', `bytes */${size}`);
    throw new RecordingError(416, 'RECORDING_RANGE_INVALID', '请求的录音范围不可读取。');
  }
  const { start, end } = part ?? { start: 0, end: size - 1 };
  reply.type('audio/wav').header('Content-Disposition', 'inline; filename="recording.wav"')
    .header('Accept-Ranges', 'bytes').header('Content-Length', end - start + 1);
  if (part) reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
  if (request.method === 'HEAD') return;
  const stream = Readable.from(waveRange(store.wavParts(meetingId), start, end), { objectMode: false });
  return signal ? addAbortSignal(signal, stream) : stream;
}
