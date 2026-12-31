export function createPcmResampler(inputRate: number, outputRate: number, emit: (sample: number) => void) {
  let filled = 0;
  let sum = 0;
  return (samples: Float32Array) => {
    for (const sample of samples) {
      let remaining = outputRate;
      while (remaining) {
        const weight = Math.min(remaining, inputRate - filled);
        sum += sample * weight;
        filled += weight;
        remaining -= weight;
        if (filled === inputRate) {
          const amplitude = Math.max(-1, Math.min(1, sum / inputRate));
          emit(Math.round(amplitude * (amplitude < 0 ? 32_768 : 32_767)));
          filled = 0;
          sum = 0;
        }
      }
    }
  };
}
