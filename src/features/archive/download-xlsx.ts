/**
 * 前端下载 XLSX：取回二进制流后用临时链接触发浏览器下载。
 * 服务端已在 Content-Disposition 指定 UTF-8 中文文件名；这里仅做错误识别与对象 URL 释放。
 */
export async function downloadXlsx(url: string, fallbackName: string, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(url, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.message === 'string' ? error.message : '导出失败，请重试。');
  }
  const blob = await response.blob();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = fileNameFromDisposition(response.headers.get('content-disposition')) ?? fallbackName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

/** 从 filename*=UTF-8''xxx 中解出文件名；解码失败回退到调用方给定名。 */
function fileNameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return null;
  }
}
