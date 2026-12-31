/**
 * 实时推送中心：按会议维护主题版本号与挂起的长轮询等待者。
 *
 * 设计要点（对应 docs/plans/2026-12-29-online-latency-diagnosis-and-realtime-push.md）：
 * - 只推「最新状态」不推事件流：客户端带上次序号 since 来，服务端发现订阅主题有更新即返回，
 *   再由路由层用生产者函数计算最新负载；重连不丢状态（状态天然幂等）。
 * - 无变化时挂起请求（长轮询），有变化立刻唤醒；响应是普通完整 JSON，不受网关流式缓冲影响。
 * - 采样器只在存在等待者时工作（hasSubscribers / activeMeetings / wanted）。
 */
export type RealtimeChanged = { seq: number; changed: string[]; reset?: boolean };

type Waiter = {
  topics: Set<string>;
  /** 主题版本前进时调用；有变化即结算，无变化保持等待。 */
  wake: () => void;
  /** 取消等待（断开、遗忘、关停）。 */
  cancel: (reset?: boolean) => void;
};

type Channel = {
  seq: number;
  topics: Map<string, number>;
  waiters: Set<Waiter>;
};

export type RealtimeHub = {
  seq(meetingId: string): number;
  /** 标记主题发生变化：递增序号、记录主题版本并唤醒订阅了这些主题的等待者。 */
  touch(meetingId: string, ...topics: string[]): void;
  /** 某会议当前被等待的主题集合（采样器据此只计算需要的信号）。 */
  wanted(meetingId: string): Set<string>;
  activeMeetings(): string[];
  hasSubscribers(): boolean;
  /**
   * 等待订阅主题变化或超时。
   * - since < 0：握手，立即返回当前序号；
   * - since 领先服务端（重启/遗忘）：返回 reset；
   * - signal 触发（客户端断开）：返回 null。
   */
  wait(meetingId: string, topics: readonly string[], since: number, holdMs: number, signal: AbortSignal): Promise<RealtimeChanged | null>;
  forget(meetingId: string): void;
  shutdown(): void;
};

export function createRealtimeHub(): RealtimeHub {
  const channels = new Map<string, Channel>();

  function channelOf(meetingId: string): Channel {
    let channel = channels.get(meetingId);
    if (!channel) {
      channel = { seq: 0, topics: new Map(), waiters: new Set() };
      channels.set(meetingId, channel);
    }
    return channel;
  }

  function seq(meetingId: string) {
    return channels.get(meetingId)?.seq ?? 0;
  }

  function touch(meetingId: string, ...topics: string[]) {
    if (!topics.length) return;
    const channel = channelOf(meetingId);
    channel.seq += 1;
    for (const topic of topics) channel.topics.set(topic, channel.seq);
    if (!channel.waiters.size) return;
    for (const waiter of [...channel.waiters]) {
      if (topics.some(topic => waiter.topics.has(topic))) waiter.wake();
    }
  }

  function wanted(meetingId: string): Set<string> {
    const result = new Set<string>();
    const channel = channels.get(meetingId);
    if (!channel) return result;
    for (const waiter of channel.waiters) for (const topic of waiter.topics) result.add(topic);
    return result;
  }

  function activeMeetings(): string[] {
    return [...channels.entries()].filter(([, channel]) => channel.waiters.size > 0).map(([id]) => id);
  }

  function hasSubscribers() {
    for (const channel of channels.values()) if (channel.waiters.size) return true;
    return false;
  }

  function wait(meetingId: string, topics: readonly string[], since: number, holdMs: number, signal: AbortSignal): Promise<RealtimeChanged | null> {
    const channel = channelOf(meetingId);
    if (since < 0) return Promise.resolve({ seq: channel.seq, changed: [] });
    if (since > channel.seq) return Promise.resolve({ seq: channel.seq, changed: [], reset: true });
    const pending = topics.filter(topic => (channel.topics.get(topic) ?? 0) > since);
    if (pending.length) return Promise.resolve({ seq: channel.seq, changed: pending });
    if (signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      let settled = false;
      const waiter: Waiter = {
        topics: new Set(topics),
        wake: () => {
          if (settled) return;
          const changed = topics.filter(topic => (channel.topics.get(topic) ?? 0) > since);
          if (!changed.length) return;
          settle({ seq: channel.seq, changed });
        },
        cancel: reset => {
          if (settled) return;
          settle(reset ? { seq: channel.seq, changed: [], reset: true } : null);
        },
      };
      const timer = setTimeout(() => { if (!settled) settle({ seq: channel.seq, changed: [] }); }, holdMs);
      const onAbort = () => waiter.cancel();
      function settle(value: RealtimeChanged | null) {
        settled = true;
        channel.waiters.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      channel.waiters.add(waiter);
    });
  }

  function forget(meetingId: string) {
    const channel = channels.get(meetingId);
    if (!channel) return;
    channels.delete(meetingId);
    for (const waiter of [...channel.waiters]) waiter.cancel(true);
  }

  function shutdown() {
    for (const channel of channels.values()) {
      for (const waiter of [...channel.waiters]) waiter.cancel();
    }
    channels.clear();
  }

  return { seq, touch, wanted, activeMeetings, hasSubscribers, wait, forget, shutdown };
}
