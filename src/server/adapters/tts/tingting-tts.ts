import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentVoiceLimits } from '../../../contracts/agent-voice.ts';

const sampleRate = 22_050;
const synthesisTimeoutMs = 10_000;
const maxWavBytes = 4 * 1024 * 1024;

export class TingtingSpeechInputError extends Error {}

function speechText(text: string) {
  const phrase = text.trim();
  if (!phrase || Array.from(phrase).length > agentVoiceLimits.maxSpeechLength) throw new TingtingSpeechInputError();
  // say accepts inline speech commands such as [[slnc 1000]].
  const safe = phrase.replace(/\[\[[\s\S]*?(?:\]\]|$)/gu, '').replaceAll('[[', '［［').trim();
  if (!safe) throw new TingtingSpeechInputError();
  return safe;
}

function render(text: string, path: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // 直接调用本机 say：sandbox-exec 在部分 macOS 版本（如 26.x）上 sandbox_apply 被禁，
    // 会导致 say 从未执行。禁网由 speechText 剥离 [[...]] 命令 + 本地 say 天然离线保证。
    const child = spawn('/usr/bin/say', [
      '-v', 'Tingting', '-r', '180', '-o', path,
      '--file-format=WAVE', `--data-format=LEI16@${sampleRate}`, '-f', '-',
    ], { stdio: ['pipe', 'ignore', 'ignore'] });
    const abort = () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGKILL');
    };
    let failed = false;
    child.once('error', () => { failed = true; });
    child.stdin.once('error', () => { failed = true; });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0 || failed) reject(new Error('本机婷婷语音合成失败。'));
      else resolve();
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else child.stdin.end(text, 'utf8');
  });
}

function isPcmWave(bytes: Buffer) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let format = false;
  let data = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > bytes.length) return false;
    if (type === 'fmt ' && size >= 16) {
      format = bytes.readUInt16LE(start) === 1 && bytes.readUInt16LE(start + 2) === 1 &&
        bytes.readUInt32LE(start + 4) === sampleRate && bytes.readUInt32LE(start + 8) === sampleRate * 2 &&
        bytes.readUInt16LE(start + 12) === 2 && bytes.readUInt16LE(start + 14) === 16;
    }
    if (type === 'data') data = size >= 2 && size % 2 === 0;
  }
  return offset === bytes.length && format && data;
}

export async function synthesizeTingting(text: string, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const phrase = speechText(text);
  if (process.platform !== 'darwin') throw new Error('本机婷婷语音需要 macOS。');
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(synthesisTimeoutMs)]);
  const directory = await mkdtemp(join(tmpdir(), 'mylubaobao-tingting-'));
  try {
    const path = join(directory, 'speech.wav');
    await render(phrase, path, bounded);
    bounded.throwIfAborted();
    if ((await stat(path)).size > maxWavBytes) throw new Error('语音片段超过大小限制。');
    const wav = await readFile(path, { signal: bounded });
    bounded.throwIfAborted();
    if (!isPcmWave(wav)) throw new Error('本机语音未返回可播放的 PCM WAV。');
    return wav;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
