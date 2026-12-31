/**
 * 自适应轮询间隔：本机/局域网 RTT 只有几毫秒时与基准间隔完全一致；
 * 云端网关单次请求可达数百毫秒，间隔自动放宽到「基准间隔」与「实测 RTT × 2」的较大值，
 * 避免请求在慢通道上排队叠加，把点击与翻页拖慢。
 */
export function adaptiveDelay(baseMs: number, rttMs: number): number {
  if (!Number.isFinite(rttMs) || rttMs <= 0) return baseMs;
  return Math.max(baseMs, Math.min(5_000, Math.round(rttMs * 2)));
}
