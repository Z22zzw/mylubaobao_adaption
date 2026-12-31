import { recordingLimits } from '../../contracts/recording.ts';

const bytesPerSecond = recordingLimits.sampleRate * recordingLimits.bytesPerSample;

export class RecordingBatch {
  private readonly bytes = new Uint8Array(bytesPerSecond);
  private used = 0;
  private startedAt = 0;
  private readonly send: (bytes: ArrayBuffer, startedAt: number) => void;

  constructor(send: (bytes: ArrayBuffer, startedAt: number) => void) {
    this.send = send;
  }

  push(buffer: ArrayBuffer, startedAt: number) {
    const input = new Uint8Array(buffer);
    if (this.used && Math.abs(startedAt - this.startedAt - this.used * 1000 / bytesPerSecond) > 2) this.flush();
    for (let offset = 0; offset < input.length;) {
      if (this.used === 0) this.startedAt = startedAt + offset * 1000 / bytesPerSecond;
      const length = Math.min(this.bytes.length - this.used, input.length - offset);
      this.bytes.set(input.subarray(offset, offset + length), this.used);
      this.used += length;
      offset += length;
      if (this.used === this.bytes.length) this.flush();
    }
  }

  flush() {
    if (this.used === 0) return;
    const bytes = this.bytes.slice(0, this.used).buffer;
    this.used = 0;
    this.send(bytes, Math.round(this.startedAt));
  }
}
