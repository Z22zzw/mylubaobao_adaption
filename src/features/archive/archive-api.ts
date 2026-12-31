import type { MeetingArchiveDetail } from '../../contracts/meeting-archive.ts';
import { MeetingRequestError } from '../meeting/meeting-api.ts';

const meetingPath = (id: string) => '/api/meetings/' + encodeURIComponent(id);
const exportPath = (id: string) => meetingPath(id) + '/export';

async function request(path: string, method: 'GET' | 'DELETE' | 'HEAD' | 'POST', signal?: AbortSignal, body?: Record<string, string | boolean>) {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(path, {
    method,
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (response.ok) return response;
  if (method === 'HEAD') {
    const message = response.status === 413 ? '会议资料过大，无法导出为单个 ZIP。'
      : response.status === 404 ? '会议档案已不存在，请返回列表。' : '无法导出会议资料，请重试。';
    throw new MeetingRequestError(message, response.status, '');
  }
  const failure = await response.json().catch(() => ({}));
  throw new MeetingRequestError(failure.message || '操作失败，请重试。', response.status, failure.code || '');
}

export const archiveApi = {
  audioUrl: (id: string) => meetingPath(id) + '/recording/audio',

  async details(id: string, signal: AbortSignal): Promise<MeetingArchiveDetail> {
    return (await request(meetingPath(id) + '/materials', 'GET', signal)).json();
  },

  async remove(id: string): Promise<void> {
    await request(meetingPath(id), 'DELETE');
  },

  async download(id: string, signal: AbortSignal) {
    const url = exportPath(id);
    await request(url, 'HEAD', signal);
    if (signal.aborted) return;
    const link = document.createElement('a');
    link.href = url;
    link.download = '';
    link.click();
  },
};
