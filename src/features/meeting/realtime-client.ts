import type { CaptionState } from '../../contracts/captions.ts';
import type { DanmakuPlayback, InteractionDisplay } from '../../contracts/interaction.ts';
import type { MeetingSnapshot } from '../../contracts/meeting.ts';
import type { MeetingMinutes } from '../../contracts/meeting-minutes.ts';

/**
 * 统一实时客户端：每场会议只保留 1 条长轮询（`/api/meetings/:id/realtime`），
 * 服务端有变化立即返回最新数据，前端各 hook 订阅自己关心的主题直接消费，不再各自短轮询。
 * 连接断开时自动重连（退避），期间各 hook 回退到原轮询节奏兜底。
 */
export type RealtimeTopic = 'session' | 'captions' | 'interaction' | 'danmaku' | 'minutes';

export interface RealtimeMessage {
  changed: RealtimeTopic[];
  reset?: boolean;
  snapshot?: MeetingSnapshot;
  captions?: CaptionState;
  display?: InteractionDisplay;
  danmaku?: { display: DanmakuPlayback | null; mobile: DanmakuPlayback | null };
  minutes?: MeetingMinutes;
}

type Subscriber = { topic: RealtimeTopic; onMessage: (message: RealtimeMessage) => void };

type Connection = {
  subscribers: Set<Subscriber>;
  seq: number;
  timer: number;
  controller: AbortController | null;
  failures: number;
  connected: boolean;
};

const connections = new Map<string, Connection>();

export function isRealtimeConnected(meetingId: string | null | undefined): boolean {
  return !!meetingId && connections.get(meetingId)?.connected === true;
}

export function subscribeRealtime(meetingId: string, topic: RealtimeTopic, onMessage: (message: RealtimeMessage) => void): () => void {
  let connection = connections.get(meetingId);
  if (!connection) {
    connection = { subscribers: new Set(), seq: -1, timer: 0, controller: null, failures: 0, connected: false };
    connections.set(meetingId, connection);
    schedule(meetingId, 0);
  }
  const subscriber: Subscriber = { topic, onMessage };
  const hadTopic = [...connection.subscribers].some(existing => existing.topic === topic);
  const hadSubscribers = connection.subscribers.size > 0;
  connection.subscribers.add(subscriber);
  if (hadSubscribers && !hadTopic && connection.connected) {
    // 已有长轮询只带了旧主题；新增主题时立即重启一次，让服务端按新的主题集合等待，别让它干等到持有时限结束。
    connection.controller?.abort();
    schedule(meetingId, 0);
  }
  return () => {
    const current = connections.get(meetingId);
    if (!current) return;
    current.subscribers.delete(subscriber);
    if (current.subscribers.size) return;
    current.controller?.abort();
    window.clearTimeout(current.timer);
    connections.delete(meetingId);
  };
}

function schedule(meetingId: string, delay: number) {
  const connection = connections.get(meetingId);
  if (!connection) return;
  window.clearTimeout(connection.timer);
  connection.timer = window.setTimeout(() => void pump(meetingId), delay);
}

async function pump(meetingId: string) {
  const connection = connections.get(meetingId);
  if (!connection || !connection.subscribers.size) return;
  const topics = [...new Set([...connection.subscribers].map(subscriber => subscriber.topic))].join(',');
  const controller = new AbortController();
  connection.controller = controller;
  const since = connection.seq;
  try {
    const response = await fetch(
      `/api/meetings/${encodeURIComponent(meetingId)}/realtime?since=${since}&topics=${encodeURIComponent(topics)}`,
      { signal: controller.signal, credentials: 'same-origin', cache: 'no-store' },
    );
    if (!response.ok) throw new Error('realtime ' + response.status);
    const data = await response.json() as RealtimeMessage & { seq?: number };
    if (typeof data.seq === 'number') connection.seq = data.seq;
    connection.failures = 0;
    const reconnected = !connection.connected;
    connection.connected = true;
    const changed = Array.isArray(data.changed) ? data.changed : [];
    if (changed.length) {
      for (const subscriber of [...connection.subscribers]) {
        if (changed.includes(subscriber.topic)) subscriber.onMessage(data);
      }
    } else if (reconnected || data.reset) {
      // 刚连上或服务端重启：通知各 hook 立即刷新一次当前数据。
      for (const subscriber of [...connection.subscribers]) subscriber.onMessage({ changed: [subscriber.topic], reset: true });
    }
    schedule(meetingId, 0);
  } catch {
    if (controller.signal.aborted) return;
    connection.connected = false;
    connection.failures += 1;
    connection.seq = -1;
    // 云网关掐断长轮询后必须快速重连；指数退避到 5 秒会把翻页同步拖成秒级延迟。
    schedule(meetingId, Math.min(1_000, 100 * 2 ** Math.min(connection.failures, 3)));
  }
}
