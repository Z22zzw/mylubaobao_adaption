/**
 * 互动墙流式滚动规划（纯函数）：
 * 把消息流按节点可视高度切成「整条对齐」的屏——每屏只包含完整消息，不拆条、不露半行；
 * 单条消息本身高于可视区时按屏分段，保证整条从头到尾都能读到。
 * 每屏按内容字数给出停留时长（1.8s + 字数 × 60ms，上限 8s），供自动滚动推进使用。
 */
export interface StreamItem {
  /** 相对滚动轨道顶部的布局像素位置（offsetTop）。 */
  top: number;
  height: number;
  chars: number;
  /** 正文首行相对轨道顶部的位置；单条高于可视区时按整行分屏。 */
  bodyTop: number;
  /** 正文行高（px）；缺失或非法时回退为像素分段。 */
  lineH: number;
}

export interface StreamScreen {
  /** 轨道向上平移的像素（translateY(-offset)）。 */
  offset: number;
  /** 该屏停留阅读的毫秒数。 */
  dwell: number;
  /** 本屏包含的首条 / 末条消息索引（闭区间）。 */
  from: number;
  to: number;
}

export const dwellMs = (chars: number) => Math.min(8000, 1800 + Math.round(chars * 60));

const charsOf = (items: StreamItem[], from: number, to: number) => {
  let sum = 0;
  for (let i = from; i <= to; i += 1) sum += items[i]!.chars;
  return sum;
};

export function planScreens(items: StreamItem[], viewport: number): StreamScreen[] {
  const screens: StreamScreen[] = [];
  if (!items.length || !(viewport > 0)) return screens;
  const last = items[items.length - 1]!;
  const end = last.top + last.height;
  let start = 0;
  while (start < items.length) {
    const first = items[start]!;
    if (first.height > viewport) {
      // 单条消息高于可视区：按整行分屏（顶部永远落在行首，停屏时不露半行）。
      const bottom = first.top + first.height;
      const bodyTop = first.bodyTop > first.top && first.bodyTop < bottom ? first.bodyTop : first.top;
      const lineH = first.lineH > 0 && Number.isFinite(first.lineH) ? first.lineH : 0;
      const offsets: number[] = [first.top];
      if (lineH > 0) {
        const lines = Math.max(1, Math.floor((viewport - (bodyTop - first.top)) / lineH));
        const step = lines * lineH;
        let top = bodyTop + step;
        for (let guard = 0; guard < 200 && top < bottom - viewport; guard += 1) {
          offsets.push(top);
          top += step;
        }
        if (bottom - offsets[offsets.length - 1]! > viewport + 0.5) offsets.push(top);
      } else {
        const step = Math.max(48, Math.floor(viewport * 0.84));
        let top = first.top + step;
        while (bottom - top > viewport + 0.5 && offsets.length < 200) { offsets.push(top); top += step; }
        if (bottom - offsets[offsets.length - 1]! > viewport + 0.5) offsets.push(Math.max(first.top, bottom - viewport));
      }
      const partDwell = Math.max(2400, Math.round(dwellMs(first.chars) / offsets.length));
      for (const offset of offsets) {
        screens.push({ offset, dwell: partDwell, from: start, to: start });
      }
      start += 1;
      continue;
    }
    if (end - first.top <= viewport) {
      // 剩余内容一屏可装下：整条装入并结束。
      screens.push({ offset: first.top, dwell: dwellMs(charsOf(items, start, items.length - 1)), from: start, to: items.length - 1 });
      break;
    }
    let stop = start;
    while (stop < items.length && items[stop]!.top + items[stop]!.height - first.top <= viewport) stop += 1;
    screens.push({ offset: first.top, dwell: dwellMs(charsOf(items, start, stop - 1)), from: start, to: stop - 1 });
    start = stop;
  }
  return screens;
}

/** 最新消息（最后一条）从哪一屏开始展示：长回答被分段时取第一段，保证从头读起。 */
export function latestStartIndex(screens: StreamScreen[]): number {
  if (!screens.length) return 0;
  const lastItem = screens[screens.length - 1]!.to;
  const start = screens.findIndex(screen => screen.to >= lastItem);
  return start < 0 ? screens.length - 1 : start;
}
