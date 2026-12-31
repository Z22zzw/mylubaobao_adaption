import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPcmResampler } from './pcm-resampler.ts';

test('44.1 kHz capture keeps exactly one second and the same samples across uneven browser blocks', () => {
  const input = Float32Array.from({ length: 44_100 }, (_, index) => Math.sin(index / 19));
  const continuous: number[] = [];
  const split: number[] = [];
  createPcmResampler(44_100, 16_000, sample => continuous.push(sample))(input);
  const write = createPcmResampler(44_100, 16_000, sample => split.push(sample));
  for (let index = 0; index < input.length; index += 127) write(input.subarray(index, index + 127));
  assert.equal(split.length, 16_000);
  assert.deepEqual(split, continuous);
});

test('48 kHz capture averages each three samples and clamps PCM16 range', () => {
  const samples: number[] = [];
  const write = createPcmResampler(48_000, 16_000, sample => samples.push(sample));
  write(Float32Array.of(1, 0, -1, 2));
  write(Float32Array.of(2, 2, -2, -2, -2));
  assert.deepEqual(samples, [0, 32_767, -32_768]);
});
