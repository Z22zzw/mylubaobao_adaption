import { useEffect, useState } from 'react';
import type { VoiceCommandDisplay } from '../../contracts/interaction.ts';
import { interactionApi } from '../meeting/meeting-api.ts';

/**
 * 语音唤醒的只读状态（不落库、由服务端按 TTL 自动省略）。
 * 仅在上课中轮询；值变化时才更新组件，避免无意义的整页刷新。
 */
export function useVoiceCommandStatus(meetingId: string | undefined, active: boolean) {
  const [status, setStatus] = useState<VoiceCommandDisplay | null>(null);
  useEffect(() => {
    if (!meetingId || !active) {
      setStatus(null);
      return;
    }
    let alive = true;
    let timer = 0;
    let signature = '';
    async function refresh() {
      const controller = new AbortController();
      try {
        const display = await interactionApi.display(meetingId!, controller.signal);
        if (!alive) return;
        const next = display.voiceCommand ?? null;
        const key = next ? `${next.state}|${next.text ?? ''}|${next.message ?? ''}|${next.at}` : '';
        if (key !== signature) {
          signature = key;
          setStatus(next);
        }
      } catch { /* 状态提示读取失败不打扰讲台 */ } finally {
        if (alive) timer = window.setTimeout(refresh, 1_200);
      }
    }
    void refresh();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [meetingId, active]);
  return status;
}

/** 语音唤醒状态的统一文案：画布轻提示与控台状态行共用，避免两处各说一套。 */
export function voiceCommandText(status: VoiceCommandDisplay | null | undefined): string {
  if (!status) return '';
  switch (status.state) {
    case 'listening':
      return status.message || '我在听… 请说「回答张三的问题」';
    case 'command':
      return `${status.text ?? ''}${status.message ? ' · ' + status.message : ''}`;
    case 'answered':
      return `${status.text ? status.text + ' · ' : ''}${status.message || '已请鲁宝宝回答'}`;
    case 'none':
      return `${status.text ? status.text + ' · ' : ''}${status.message || '未匹配到指令'}`;
    case 'error':
      return `${status.text ? status.text + ' · ' : ''}${status.message || '鲁宝宝暂时没能回答'}`;
    default:
      return status.message ?? '';
  }
}
