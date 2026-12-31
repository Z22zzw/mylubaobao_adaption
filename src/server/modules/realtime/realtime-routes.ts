import type { FastifyInstance } from 'fastify';
import { createRealtimeHub, type RealtimeHub } from './realtime-hub.ts';

export const realtimeTopics = ['session', 'captions', 'interaction', 'danmaku', 'minutes'] as const;
export type RealtimeTopic = typeof realtimeTopics[number];
/** session 由会议状态写入点直接唤醒，不参与轻量签名采样。 */
export type SamplerTopic = Exclude<RealtimeTopic, 'session'>;

export type RealtimeSources = {
  /** 会议快照（非当前会议返回 null）。 */
  snapshot: (meetingId: string) => unknown;
  captions: (meetingId: string) => unknown;
  display: (meetingId: string) => unknown;
  danmaku: (meetingId: string) => unknown;
  minutes: (meetingId: string) => unknown;
  /** 其余主题当前的轻量变化签名：只读标量字段，变化才唤醒等待者。 */
  signatures: (meetingId: string) => Partial<Record<SamplerTopic, string>>;
};

const holdMs = 15_000;
const sampleMs = 150;

export function registerRealtimeRoutes(app: FastifyInstance, sources: RealtimeSources) {
  const hub: RealtimeHub = createRealtimeHub();
  const lastSignature = new Map<string, Partial<Record<SamplerTopic, string>>>();
  const sampler = setInterval(() => {
    if (!hub.hasSubscribers()) return;
    for (const meetingId of hub.activeMeetings()) {
      const wanted = [...hub.wanted(meetingId)].filter((topic): topic is SamplerTopic => topic !== 'session');
      if (!wanted.length) continue;
      let next: Partial<Record<SamplerTopic, string>>;
      try { next = sources.signatures(meetingId); } catch { continue; }
      const previous = lastSignature.get(meetingId);
      const changed = wanted.filter(topic => previous?.[topic] !== next[topic]);
      if (previous && changed.length) hub.touch(meetingId, ...changed);
      lastSignature.set(meetingId, next);
    }
  }, sampleMs);
  sampler.unref?.();

  app.addHook('preClose', async () => {
    clearInterval(sampler);
    hub.shutdown();
  });

  app.get<{ Params: { id: string }; Querystring: { since?: string; topics?: string } }>(
    '/api/meetings/:id/realtime', async (request, reply) => {
      const meetingId = request.params.id;
      const sinceRaw = Number(request.query.since ?? -1);
      const since = Number.isFinite(sinceRaw) ? sinceRaw : -1;
      const requested = typeof request.query.topics === 'string' ? request.query.topics.split(',') : [...realtimeTopics];
      const topics = requested.filter((topic): topic is RealtimeTopic => (realtimeTopics as readonly string[]).includes(topic));
      const abort = new AbortController();
      const onClose = () => abort.abort();
      request.raw.on('close', onClose);
      try {
        // 握手（since<0）立即返回当前序号，让客户端从最新状态开始长轮询。
        const result = await hub.wait(meetingId, topics, since, holdMs, abort.signal);
        if (!result) return reply.code(204).send();
        const changed = result.reset ? topics : result.changed as RealtimeTopic[];
        const payload: Record<string, unknown> = { seq: result.seq, changed };
        if (result.reset) payload.reset = true;
        // 握手/重置不携带数据，由客户端触发各自刷新，避免把全量快照推给刚连上的页面。
        if (since >= 0 && changed.length) {
          if (changed.includes('session')) payload.snapshot = sources.snapshot(meetingId);
          if (changed.includes('captions')) payload.captions = sources.captions(meetingId);
          if (changed.includes('interaction')) payload.display = sources.display(meetingId);
          if (changed.includes('danmaku')) payload.danmaku = sources.danmaku(meetingId);
          if (changed.includes('minutes')) payload.minutes = sources.minutes(meetingId);
        }
        return payload;
      } finally {
        request.raw.off('close', onClose);
      }
    });
  return hub;
}
