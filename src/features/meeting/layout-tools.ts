import { clampRect, isRetiredDisplayModule, layoutLimits } from '../../contracts/layout.ts';
import type { CanvasLayout, LayoutModuleId, LayoutNode, LayoutRect, LayoutScheme, Surface } from '../../contracts/layout.ts';

type Template = NonNullable<CanvasLayout['template']>;
type Place = (node: LayoutNode | undefined, x: number, y: number, width: number, height: number) => void;
type EnabledModules = Map<LayoutModuleId, LayoutNode>;

/** 模板/方案里媒体模块按内容比例在分配区域内等比居中：课件 16:9、二维码 1:1，避免选框大于画面留白。 */
function fitMedia(id: LayoutModuleId, rect: LayoutRect): LayoutRect {
  const ratio = id === 'course' ? 16 / 9 : id === 'qr' ? 1 : undefined;
  if (!ratio) return rect;
  const width = Math.min(rect.width, Math.round(rect.height * ratio));
  const height = Math.round(width / ratio);
  return {
    x: Math.round(rect.x + (rect.width - width) / 2),
    y: Math.round(rect.y + (rect.height - height) / 2),
    width,
    height,
  };
}

const featuredIds = new Set<LayoutModuleId>(['title', 'course', 'captions', 'danmaku', 'mobile-input', 'mobile-sidebar']);

export function setLayoutModuleEnabled(layout: CanvasLayout, id: LayoutModuleId, enabled: boolean): CanvasLayout {
  const node = layout.nodes.find(entry => entry.id === id);
  if (!node || node.enabled === enabled) return layout;
  return { ...layout, nodes: layout.nodes.map(entry => entry === node ? { ...node, enabled } : entry) };
}

function placeGrid(items: LayoutNode[], place: Place, x: number, y: number, width: number, height: number, columns: number) {
  if (!items.length) return;
  if (columns === 1) {
    const gap = .01;
    const weights = items.map((node) => {
      if (node.id === 'qr') return 4;
      if (node.id === 'clock') return 3.5;
      return Math.max(3, node.text.split('\n').length + 1);
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const available = height - gap * (items.length - 1);
    let top = y;
    items.forEach((node, index) => {
      const rowHeight = available * weights[index] / total;
      place(node, x, top, width, rowHeight);
      top += rowHeight + gap;
    });
    return;
  }

  const gap = .018;
  const rows = Math.ceil(items.length / columns);
  const cellWidth = (width - gap * (columns - 1)) / columns;
  const cellHeight = (height - gap * (rows - 1)) / rows;
  items.forEach((node, index) => place(
    node,
    x + index % columns * (cellWidth + gap),
    y + Math.floor(index / columns) * (cellHeight + gap),
    cellWidth,
    cellHeight,
  ));
}

function placeDisplay(nodes: EnabledModules, extras: LayoutNode[], place: Place, template: Template) {
  const title = nodes.get('title');
  const course = nodes.get('course');
  const captions = nodes.get('captions');
  const danmaku = nodes.get('danmaku');
  place(title, .035, .035, .93, .07);
  place(captions, .035, .875, .93, .065);
  place(danmaku, .035, .945, .93, .05);

  const top = title ? .145 : .045;
  const end = captions ? .84 : danmaku ? .915 : .955;
  const height = end - top;
  const columns = Math.min(3, Math.max(1, extras.length));

  if (!course) {
    placeGrid(extras, place, .035, top, .93, height, columns);
  } else if (!extras.length) {
    place(course, .035, top, .93, height);
  } else if (template === 'balanced') {
    const many = extras.length > 3;
    const courseHeight = height * (many ? .49 : .61);
    const extrasTop = height * (many ? .53 : .65);
    place(course, .035, top, .93, courseHeight);
    placeGrid(extras, place, .035, top + extrasTop, .93, height - extrasTop, columns);
  } else {
    const content = template === 'content';
    place(course, .035, top, content ? .675 : .52, height);
    placeGrid(extras, place, content ? .745 : .59, top, content ? .22 : .375, height, !content && extras.length > 3 ? 2 : 1);
  }
}

function placeMobile(nodes: EnabledModules, extras: LayoutNode[], place: Place, template: Template) {
  const title = nodes.get('title');
  const course = nodes.get('course');
  const captions = nodes.get('captions');
  const danmaku = nodes.get('danmaku');
  const input = nodes.get('mobile-input');
  const sidebar = nodes.get('mobile-sidebar');

  const left = sidebar ? .24 : .055;
  const width = sidebar ? .705 : .89;
  place(title, .055, .025, .89, .06);
  let bottom = .97;
  if (input) {
    place(input, .055, .91, .89, .065);
    bottom = .89;
  }
  if (danmaku) {
    place(danmaku, .055, bottom - .04, .89, .032);
    bottom -= .055;
  }
  if (captions) {
    place(captions, left, bottom - .065, width, .06);
    bottom -= .085;
  }

  const top = title ? .11 : .04;
  const courseHeight = { content: .30, interaction: .21, balanced: .25 }[template];
  place(course, left, top, width, courseHeight);
  place(sidebar, .035, top, .18, Math.min(.36, bottom - top));
  const start = course ? top + courseHeight + .02 : top;
  const columns = (template === 'balanced' && extras.length > 2) || extras.length > 5 ? 2 : 1;
  placeGrid(extras, place, left, start, width, bottom - start, columns);
}

export function applyLayoutTemplate(layout: CanvasLayout, surface: Surface, template: Template): CanvasLayout {
  const nodes = new Map(layout.nodes.filter((node) => node.enabled).map((node) => [node.id, node]));
  const extras = [...nodes.values()].filter((node) => !featuredIds.has(node.id));
  const positions = new Map<LayoutModuleId, LayoutNode['rect']>();
  const place: Place = (node, x, y, width, height) => {
    if (!node) return;
    positions.set(node.id, clampRect({
      x: x * layout.width,
      y: y * layout.height,
      width: width * layout.width,
      height: height * layout.height,
    }, layout));
  };

  if (surface === 'mobile') placeMobile(nodes, extras, place, template);
  else placeDisplay(nodes, extras, place, template);
  // 媒体模块（课件/二维码）在分配格内按内容比例等比居中，选框与画面同边界。
  for (const [id, rect] of positions) {
    const fitted = fitMedia(id, rect);
    if (fitted !== rect) positions.set(id, clampRect(fitted, layout));
  }

  return {
    ...layout,
    template,
    nodes: layout.nodes.map((node) => {
      const rect = positions.get(node.id);
      return rect ? { ...node, rect } : node;
    }),
  };
}

/** standard 方案的右侧整卡：标题/倒计时/高频问题/纪要共用一张卡，二维码在卡外。 */
function standardInfoRects(layout: CanvasLayout) {
  const x = .68;
  const width = .28;
  const rect = (y: number, height: number) => clampRect({
    x: x * layout.width, y: y * layout.height,
    width: width * layout.width, height: height * layout.height,
  }, layout);
  return {
    card: rect(.04, .82),
    title: rect(.04, .10),
    clock: rect(.14, .13),
    questions: rect(.27, .24),
    minutes: rect(.51, .35),
    qr: fitMedia('qr', rect(.87, .10)),
    course: fitMedia('course', clampRect({ x: .04 * layout.width, y: .14 * layout.height,
      width: .62 * layout.width, height: .72 * layout.height }, layout)),
    captions: clampRect({ x: .04 * layout.width, y: .885 * layout.height,
      width: .92 * layout.width, height: .07 * layout.height }, layout),
  };
}

/** 演讲方案的实时整卡：字幕置顶、二维码右上、课件居左大区、右侧实时模块整卡。 */
function speechRects(layout: CanvasLayout) {
  const rect = (x: number, y: number, width: number, height: number) => clampRect({
    x: x * layout.width, y: y * layout.height,
    width: width * layout.width, height: height * layout.height,
  }, layout);
  return {
    captions: rect(.035, .025, .79, .09),
    qr: fitMedia('qr', rect(.85, .02, .115, .095)),
    course: fitMedia('course', rect(.035, .14, .60, .83)),
    card: rect(.66, .14, .305, .83),
    title: rect(.66, .14, .305, .10),
    clock: rect(.66, .245, .305, .12),
    questions: rect(.66, .38, .305, .25),
    minutes: rect(.66, .14, .305, .83),
  };
}

/** 退出整卡到自由布局时，把纪要节点恢复到它自己的分区尺寸。 */
function leaveComposite(layout: CanvasLayout, minutesRect: LayoutRect): CanvasLayout {
  return { ...layout, scheme: 'custom', template: layout.template, nodes: layout.nodes.map(node =>
    node.id === 'minutes' && node.options.composite
      ? { ...node, rect: minutesRect, options: { ...node.options, composite: false } } : node,
  ) };
}

/**
 * 放映方案预设：
 * - standard（讲课）：左侧课件大区 + 右侧信息整卡 + 底部字幕，细圆角框与分隔线。
 * - speech（演讲）：顶部实时字幕 + 右上二维码 + 左侧课件大区 + 右侧实时模块整卡。
 * - custom（自定义）：保留自由布局语义。
 * 老快照的 standard 自动落到讲课预设；两个预设的整卡都由 minutes 节点承载，可编辑/移动/缩放。
 */
export function applyScheme(layout: CanvasLayout, surface: Surface, scheme: CanvasLayout['scheme']): CanvasLayout {
  const next: LayoutScheme = scheme ?? 'standard';
  if (next === 'custom') return leaveComposite(layout, standardInfoRects(layout).minutes);
  if (surface === 'mobile') return { ...layout, scheme: next };

  const info = next === 'speech' ? speechRects(layout) : standardInfoRects(layout);
  const positions = new Map<LayoutModuleId, LayoutNode['rect']>([
    ['course', info.course],
    ['captions', info.captions],
    ['title', info.title], ['clock', info.clock], ['questions', info.questions],
    ['minutes', info.card], ['qr', info.qr],
  ]);

  return {
    ...layout,
    scheme: next,
    template: null,
    decorations: { frames: true, radius: 18,
      dividers: { enabled: true, color: '#e5e7eb', width: 1, style: 'solid' } },
    nodes: layout.nodes.map(node => {
      // 已下线的大屏模块（实时字幕 / 互动弹幕）不再随方案启用，仅保留节点数据兼容旧快照。
      if (isRetiredDisplayModule(node.id)) return node.enabled ? { ...node, enabled: false } : node;
      const rect = positions.get(node.id);
      return rect ? { ...node, rect, enabled: true,
        ...(node.id === 'minutes' ? { options: { ...node.options, composite: true } } : {}) }
        : node.enabled ? { ...node, enabled: false } : node;
    }),
  };
}

/** 画布属性「放映方案」选项：默认布局排在讲课前面，其余顺延。 */
export type SchemeChoice = 'default' | 'standard' | 'speech' | 'custom';

/** 当前画布落在哪个放映方案选项：默认布局 = 自定义方案 + 内容优先模板。 */
export function schemeChoiceOf(layout: CanvasLayout): SchemeChoice {
  const scheme = layout.scheme ?? 'standard';
  if (scheme === 'standard') return 'standard';
  if (scheme === 'speech') return 'speech';
  return layout.template === 'content' ? 'default' : 'custom';
}

/**
 * 「默认布局」固定网格（1920×1080 基准，按当前画布尺寸等比映射）：
 * 顶行 标题 + 倒计时 + 二维码；主体 课件大区（16:9）+ 右侧互动展示整列；
 * 底行 现场同学 + 课堂纪要。外边距 24、列间距 20、行间距 16，各模块与边界严格对齐。
 */
const defaultDisplayRects: Readonly<Partial<Record<LayoutModuleId, LayoutRect>>> = {
  title: { x: 24, y: 24, width: 1280, height: 112 },
  clock: { x: 1324, y: 24, width: 440, height: 112 },
  qr: { x: 1784, y: 24, width: 112, height: 112 },
  course: { x: 24, y: 152, width: 1280, height: 720 },
  questions: { x: 1324, y: 152, width: 572, height: 904 },
  presence: { x: 24, y: 1008, width: 240, height: 48 },
  minutes: { x: 284, y: 888, width: 1020, height: 168 },
};

/** 套用「默认布局」：大屏落固定网格并启用该套模块；手机端沿用内容优先模板。 */
export function applyDefaultLayout(layout: CanvasLayout, surface: Surface): CanvasLayout {
  if (surface === 'mobile') {
    return { ...applyLayoutTemplate(layout, 'mobile', 'content'), scheme: 'custom', template: 'content' };
  }
  const sx = layout.width / 1920;
  const sy = layout.height / 1080;
  const positions = new Map<LayoutModuleId, LayoutRect>();
  for (const [id, base] of Object.entries(defaultDisplayRects) as [LayoutModuleId, LayoutRect][]) {
    positions.set(id, fitMedia(id, clampRect({
      x: Math.round(base.x * sx),
      y: Math.round(base.y * sy),
      width: Math.round(base.width * sx),
      height: Math.round(base.height * sy),
    }, layout)));
  }
  return {
    ...layout,
    scheme: 'custom',
    template: 'content',
    nodes: layout.nodes.map(node => {
      const rect = positions.get(node.id);
      if (!rect) return node.enabled ? { ...node, enabled: false } : node;
      return {
        ...node, rect, enabled: true,
        ...(node.id === 'minutes' && node.options.composite
          ? { options: { ...node.options, composite: false } } : {}),
      };
    }),
  };
}

/** 切换放映方案：默认布局套用固定网格（自定义方案 + template=content）；自定义为自由布局（清掉模板标记）。 */
export function applySchemeChoice(layout: CanvasLayout, surface: Surface, choice: SchemeChoice): CanvasLayout {
  if (choice === 'default') {
    // 从整卡方案切回时先退出整卡（还原纪要尺寸与 composite 标记），再套默认布局网格。
    const base = (layout.scheme ?? 'standard') === 'custom' ? layout : applyScheme(layout, surface, 'custom');
    return applyDefaultLayout(base, surface);
  }
  if (choice === 'custom') {
    const next = applyScheme(layout, surface, 'custom');
    return next.template === 'content' ? { ...next, template: null } : next;
  }
  return applyScheme(layout, surface, choice);
}

/** 统一文字设置：字号为正文基准，标题/字幕按固定比例放大保持层级。 */
export interface UnifiedTextStyle {
  size: number;
  color: string;
  weight?: number;
  bold?: boolean;
}

/** 标题与字幕相对正文的字号比例（默认 64 / 44 对 36）。 */
export const titleSizeRatio = 64 / 36;
export const captionSizeRatio = 44 / 36;

export function styleWeight(style: { weight?: number; bold?: boolean }): number {
  return style.weight ?? (style.bold ? 700 : 500);
}

export function unifyLayoutText(layout: CanvasLayout, style: UnifiedTextStyle): CanvasLayout {
  const weight = styleWeight(style);
  const bold = weight >= 600;
  return {
    ...layout,
    nodes: layout.nodes.map((node) => {
      if (node.id === 'course') return node;
      const scale = node.id === 'title' ? titleSizeRatio : node.id === 'captions' ? captionSizeRatio : 1;
      const size = Math.min(layoutLimits.textSize.max, Math.max(layoutLimits.textSize.min, Math.round(style.size * scale)));
      return { ...node, style: { ...node.style, size, color: style.color, weight, bold } };
    }),
  };
}

