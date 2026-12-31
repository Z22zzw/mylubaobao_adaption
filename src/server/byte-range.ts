export function byteRange(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined;
  if (!match[1]) return last > 0 ? { start: Math.max(size - last, 0), end: size - 1 } : undefined;
  const end = match[2] ? Math.min(last, size - 1) : size - 1;
  return first <= end ? { start: first, end } : undefined;
}
