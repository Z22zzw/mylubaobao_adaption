import { parse } from '@web-ppt/core';
import { Viewer } from '@web-ppt/viewer-core';

// 参与页桌面端通过 /participant-assets/participant-ppt.js 动态加载本模块；
// 独立入口会被 rollup 摇树掉具名导出，统一挂到全局对象上供左栏课件读取。
function mountPpt(container: HTMLElement, bytes: ArrayBuffer, page: number) {
  return parse(bytes).then(presentation => {
    const viewer = new Viewer(container, presentation, {
      index: Math.max(0, Math.min(presentation.slides.length - 1, page - 1)),
      animate: false, autoAdvance: false, media: 'badge', skipHidden: true,
    });
    return {
      get count() { return presentation.slides.length; },
      page(value: number) { viewer.goTo(Math.max(0, Math.min(presentation.slides.length - 1, value - 1))); },
      destroy() { viewer.destroy(); presentation.dispose?.(); container.replaceChildren(); },
    };
  });
}

(globalThis as { mylubaobaoPpt?: { mount: typeof mountPpt } }).mylubaobaoPpt = { mount: mountPpt };
