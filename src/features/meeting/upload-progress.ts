/**
 * 上传进度只用于界面提示，不参与任何判定。
 * 150 MB 课件在 600 KB/s 的上行要传 4 分钟，只显示「正在保存文件…」会让用户
 * 以为卡死并强行刷新；这里把字节数折成百分比文案。
 */
export function uploadPercentOf(sent: number, total: number) {
  if (!Number.isFinite(total) || total <= 0) return null;
  // 留 1% 给服务端合并与校验，避免界面停在 100% 却还没拿到资产。
  return Math.min(0.99, Math.max(0, sent / total));
}

export function uploadLabel(percent: number | null | undefined, action: string) {
  if (percent === null || percent === undefined) return action;
  return '正在上传 ' + Math.round(percent * 100) + '%';
}
