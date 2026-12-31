import { normalizeVoiceCommand } from '../../contracts/actions.ts';

export const latestMeetingRecordCommand = '打开最近一堂课堂记录';
export const exportMeetingRecordCommand = '导出会议资料';
export const deleteMeetingRecordCommand = '删除本堂课堂记录';

export function matchesLatestMeetingRecordCommand(text: string) {
  return normalizeVoiceCommand(text) === latestMeetingRecordCommand;
}

export function matchesExportMeetingRecordCommand(text: string) {
  return normalizeVoiceCommand(text) === exportMeetingRecordCommand;
}

export function matchesDeleteMeetingRecordCommand(text: string) {
  return normalizeVoiceCommand(text) === deleteMeetingRecordCommand;
}
