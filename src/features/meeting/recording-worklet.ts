import { recordingLimits } from '../../contracts/recording.ts';
import { captionLimits } from '../../contracts/captions.ts';
import { createPcmResampler } from './pcm-resampler.ts';

declare const sampleRate: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

export type RecordingFrame =
  | { type: 'pcm'; offset: number; bytes: ArrayBuffer }
  | { type: 'flushed'; inputStalled: boolean }
  | { type: 'overflow' };

const outputRate = recordingLimits.sampleRate;
const bytesPerSample = recordingLimits.bytesPerSample;
// A rendering quantum can run late or in a burst without losing any input.
const renderDelayToleranceMs = 200;

class RecordingProcessor extends AudioWorkletProcessor {
  private buffer = new DataView(new ArrayBuffer(captionLimits.maxFrameBytes));
  private cursor = 0;
  private offset = 0;
  private pending = 0;
  private stopped = false;
  private readonly trackTimeline: boolean;
  private readonly initializedAt = Date.now();
  private missingInput = false;
  private previousFrame = 0;
  private previousEnd = 0;
  private previousAt = 0;
  private write = this.resampler();

  private resampler() {
    return createPcmResampler(sampleRate, outputRate, (sample) => {
      this.buffer.setInt16(this.cursor, sample, true);
      this.cursor += bytesPerSample;
      if (this.cursor === this.buffer.byteLength) this.emit();
    });
  }

  constructor(options?: AudioWorkletNodeOptions) {
    super();
    this.trackTimeline = options?.processorOptions?.trackTimeline === true;
    this.port.onmessage = (event: MessageEvent<string>) => {
      if (event.data === 'accepted') {
        this.pending = Math.max(0, this.pending - 1);
        return;
      }
      if ((event.data !== 'flush' && event.data !== 'finish') || this.stopped) return;
      if (event.data === 'finish') this.stopped = true;
      this.emit();
      const inputStalled = this.trackTimeline && (this.missingInput ||
        Date.now() - (this.previousAt || this.initializedAt) >= renderDelayToleranceMs);
      this.port.postMessage({ type: 'flushed', inputStalled } satisfies RecordingFrame);
    };
  }

  private emit() {
    if (!this.cursor) return;
    if (this.pending >= 30) {
      this.stopped = true;
      this.cursor = 0;
      this.port.postMessage({ type: 'overflow' } satisfies RecordingFrame);
      return;
    }
    const bytes = this.buffer.buffer.slice(0, this.cursor);
    this.port.postMessage({ type: 'pcm', offset: this.offset, bytes } satisfies RecordingFrame, [bytes]);
    this.pending++;
    this.offset += this.cursor / bytesPerSample;
    this.cursor = 0;
  }

  process(inputs: Float32Array[][]) {
    if (this.stopped) return false;
    const mono = inputs[0]?.[0];
    if (!this.trackTimeline) {
      if (mono) this.write(mono);
      return true;
    }
    if (!mono?.length) {
      if (!this.missingInput) {
        this.missingInput = true;
        this.emit();
      }
      return !this.stopped;
    }
    const at = Date.now();
    let skippedMs = 0;
    if (this.previousEnd) {
      const missingFrames = Math.max(0, currentFrame - this.previousEnd);
      // AudioContext's sample clock stops advancing when the context is suspended.
      const wallDelay = at - this.previousAt - (currentFrame - this.previousFrame) * 1_000 / sampleRate;
      skippedMs = missingFrames * 1_000 / sampleRate + (wallDelay >= renderDelayToleranceMs ? wallDelay : 0);
    } else if (at - this.initializedAt >= renderDelayToleranceMs) {
      skippedMs = at - this.initializedAt;
    }
    const skippedSamples = Math.round(skippedMs * outputRate / 1_000);
    if (skippedSamples) {
      this.emit();
      if (this.stopped) return false;
      this.offset += skippedSamples;
      this.write = this.resampler();
    }
    this.previousFrame = currentFrame;
    this.previousEnd = currentFrame + mono.length;
    this.previousAt = at;
    this.missingInput = false;
    this.write(mono);
    if (skippedSamples) this.emit();
    return true;
  }
}

registerProcessor('meeting-recording', RecordingProcessor);
