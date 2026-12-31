import type { MinutesLiveStatus } from '../../contracts/meeting-minutes.ts';

/**
 * 课堂纪要画布空态文案（0 阶段且无实时总结时显示）。
 * 只表达真实状态：开始整理前 / 正在听并会马上整理 / 请求在途。
 * 不向观众暴露已记录字数与待整理字数等流水线诊断。
 */
export function minutesEmptyText(liveStatus: MinutesLiveStatus | undefined, running: boolean): string {
  if (!running) return '本场还没有阶段纪要';
  if (liveStatus?.state === 'drafting' || liveStatus?.state === 'finalizing') return '正在整理刚才的讲解…';
  if (liveStatus?.state === 'silent') return '长时间未识别到新字幕，请检查麦克风输入';
  if (liveStatus?.state === 'noop') return '本段暂无新要点，继续听讲中…';
  const captions = liveStatus?.captionChars ?? 0;
  if (captions <= 0) return '开始讲课后自动整理';
  return '正在听，马上整理…';
}
