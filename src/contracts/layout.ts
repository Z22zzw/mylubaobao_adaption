export type Surface = 'display' | 'mobile';
export type LayoutTemplate = 'content' | 'interaction' | 'balanced';
/** 放映方案：standard=讲课（成品整卡排版）、speech=演讲（顶字幕+左课件+右实时整卡）、custom=自由布局。 */
export type LayoutScheme = 'standard' | 'speech' | 'custom';

/** 讲课与演讲方案都用「纪要节点承载整卡」的合成排版；自定义为逐个模块。 */
export const isCompositeScheme = (scheme: LayoutScheme | undefined): boolean =>
  scheme === 'standard' || scheme === 'speech';

export const moduleLabels = {
  course: '课件',
  title: '自定义标题',
  clock: '倒计时',
  qr: '互动码',
  questions: '互动展示',
  presence: '现场同学',
  minutes: '课堂纪要',
  data: '实时互动数据',
  captions: '实时字幕',
  danmaku: '互动弹幕',
  'mobile-input': '输入框样式',
  'mobile-sidebar': '侧边栏样式',
  'student-profile': '学生档案',
  classwork: '随堂作业',
  learner: '学习生',
} as const;

export const mobileMenuLabels = {
  minutes: '课堂纪要',
  transcript: '会议实录',
  questions: '高频问题',
  learner: '学习生',
  'student-profile': '学生档案',
  classwork: '随堂作业',
} as const;

export type LayoutModuleId = keyof typeof moduleLabels;
export type MobileMenuId = keyof typeof mobileMenuLabels;

export const dynamicTextIds = [
  'qr', 'questions', 'presence', 'minutes', 'data', 'captions', 'danmaku', 'student-profile', 'classwork', 'learner',
] as const;
export type DynamicTextId = typeof dynamicTextIds[number];

export const isDynamicTextId = (value: unknown): value is DynamicTextId => dynamicTextIds.some(id => id === value);

// 强制实时节点：始终显示现场数据，不提供「人工显示文字」覆盖（面板输入、画布双击、历史覆盖均停用）。
// 其余动态节点（captions/student-profile/classwork/learner）仍保留人工覆盖能力。
export const forcedLiveTextIds = ['qr', 'questions', 'presence', 'minutes', 'data', 'danmaku'] as const satisfies readonly DynamicTextId[];
const forcedLiveSet: ReadonlySet<DynamicTextId> = new Set(forcedLiveTextIds);
export const isForcedLiveText = (value: DynamicTextId): boolean => forcedLiveSet.has(value);

/**
 * 已下线的大屏画布模块（实时字幕 / 互动弹幕 / 实时互动数据）：不再出现在控台「模块显示」列表，也不会在画布上渲染。
 * 为兼容历史布局仍保留节点数据（手机端实时字幕开关仍读取 mobile.captions），
 * 读取大屏布局时会被统一置为关闭。
 */
export const retiredDisplayModuleIds = ['captions', 'danmaku', 'data'] as const satisfies readonly LayoutModuleId[];
const retiredDisplaySet: ReadonlySet<LayoutModuleId> = new Set(retiredDisplayModuleIds);
export const isRetiredDisplayModule = (id: LayoutModuleId): boolean => retiredDisplaySet.has(id);

export interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextStyle {
  family: 'system' | 'sans' | 'serif';
  size: number;
  color: string;
  bold: boolean;
  shadow: boolean;
  underline: boolean;
  spacing: number;
  /** 字重：400 常规 / 500 适中 / 700 加粗；缺省时由 bold 推导（兼容旧快照）。 */
  weight?: number;
}

export interface NodeOptions {
  chart?: 'bar' | 'ring' | 'percent';
  danmakuStyle?: 'text' | 'bubble' | 'outline';
  speed?: 'slow' | 'normal' | 'fast';
  inputStyle?: 'rounded' | 'pill' | 'underline';
  sidebarStyle?: 'icons' | 'text' | 'cards';
  menu?: MobileMenuId[];
  /** standard 方案里纪要节点承载标题/倒计时/互动展示/纪要整卡。 */
  composite?: boolean;
  /** 互动展示设置：鲁宝宝发言上屏播报（缺省视为开启，兼容旧布局）。 */
  botOverlay?: boolean;
  /** 现场同学两行版标记：旧布局一次性增高迁移后写入，之后不再覆盖用户手动尺寸。 */
  presenceLayout?: 'two-row';
}

export interface LayoutNode {
  id: LayoutModuleId;
  enabled: boolean;
  rect: LayoutRect;
  text: string;
  style: TextStyle;
  options: NodeOptions;
}

export interface CanvasLayout {
  width: number;
  height: number;
  sizeMode: 'preset' | 'custom';
  background: { color: string; assetId: string | null };
  nodes: LayoutNode[];
  courseQueue: string[];
  activeCourseId: string | null;
  decorations: {
    frames: boolean;
    radius: number;
    dividers: { enabled: boolean; color: string; width: number; style: 'solid' | 'dashed' };
  };
  template: LayoutTemplate | null;
  /** 缺省视为 standard，兼容旧快照。 */
  scheme?: LayoutScheme;
}

export const layoutLimits = {
  width: { min: 320, max: 7680 },
  height: { min: 240, max: 7680 },
  textSize: { min: 12, max: 160 },
  spacing: { min: -2, max: 24, step: 0.5 },
  radius: { min: 0, max: 80 },
  dividerWidth: { min: 1, max: 6 },
  textLength: 4000,
} as const;

export const layoutPresets = {
  display: [
    { width: 1920, height: 1080, label: '16:9 · 1920 × 1080' },
    { width: 1440, height: 1080, label: '4:3 · 1440 × 1080' },
    { width: 2560, height: 1080, label: '21:9 · 2560 × 1080' },
    { width: 1080, height: 1920, label: '9:16 · 1080 × 1920' },
    { width: 1080, height: 1080, label: '1:1 · 1080 × 1080' },
  ],
  mobile: [
    { width: 1080, height: 1920, label: '9:16 · 1080 × 1920' },
    { width: 1080, height: 2340, label: '1080 × 2340' },
    { width: 1080, height: 2400, label: '1080 × 2400' },
  ],
} as const;

type Coordinates = [x: number, y: number, width: number, height: number];
const displayRects = {
  course: [64, 150, 1250, 703],
  title: [64, 34, 1250, 92],
  clock: [1390, 50, 440, 145],
  qr: [1390, 220, 180, 180],
  questions: [1390, 440, 440, 190],
  // 现场同学（举手平铺一行 + 在线同学叠放一行）是单个画布模块，两行版默认高度 190。
  presence: [1310, 850, 548, 190],
  minutes: [1390, 650, 440, 190],
  data: [1390, 440, 440, 320],
  captions: [64, 890, 1250, 90],
  danmaku: [64, 996, 1760, 72],
} satisfies Partial<Record<LayoutModuleId, Coordinates>>;
const mobileRects = {
  course: [60, 190, 960, 540],
  title: [60, 50, 960, 110],
  clock: [60, 940, 580, 160],
  qr: [700, 940, 300, 300],
  questions: [60, 1360, 960, 200],
  presence: [60, 1770, 960, 130],
  minutes: [60, 1590, 960, 220],
  data: [60, 1140, 580, 160],
  captions: [60, 760, 960, 140],
  danmaku: [60, 1830, 960, 60],
  'mobile-input': [60, 1750, 960, 120],
  'mobile-sidebar': [40, 1000, 220, 600],
  'student-profile': [310, 1000, 710, 220],
  classwork: [310, 1260, 710, 220],
  learner: [310, 1520, 710, 180],
} satisfies Record<LayoutModuleId, Coordinates>;

const staticText: Partial<Record<LayoutModuleId, string>> = {
  title: '我的演示',
  clock: '剩余时间',
  'mobile-input': '输入你的问题…',
};

function defaultOptions(id: LayoutModuleId): NodeOptions {
  switch (id) {
    case 'data': return { chart: 'bar' };
    case 'danmaku': return { danmakuStyle: 'text', speed: 'normal' };
    case 'mobile-input': return { inputStyle: 'rounded' };
    case 'mobile-sidebar': return { sidebarStyle: 'icons', menu: ['minutes', 'transcript', 'questions', 'learner'] };
    case 'presence': return { presenceLayout: 'two-row' };
    default: return {};
  }
}

export function defaultLayout(surface: Surface): CanvasLayout {
  const { width, height } = layoutPresets[surface][0];
  const rects = surface === 'mobile' ? mobileRects : displayRects;
  const nodes = (Object.entries(rects) as [LayoutModuleId, Coordinates][]).map(([id, [x, y, width, height]]): LayoutNode => ({
    id,
    enabled: id === 'course' || id === 'title' || id === 'clock' || id === 'qr',
    rect: { x, y, width, height },
    text: staticText[id] ?? '',
    style: { family: 'system', size: id === 'title' ? 64 : id === 'captions' ? 44 : 36,
      color: '#1d2129', bold: false, shadow: false, underline: false, spacing: 0, weight: 500 },
    options: defaultOptions(id),
  }));
  return { width, height, sizeMode: 'preset', background: { color: '#fafbf7', assetId: null },
    nodes, courseQueue: [], activeCourseId: null,
    decorations: { frames: false, radius: 14, dividers: { enabled: false, color: '#e5e7eb', width: 1, style: 'solid' } },
    template: null, scheme: 'standard' };
}

function bounded(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function clampRect(rect: LayoutRect, board: Pick<CanvasLayout, 'width' | 'height'>): LayoutRect {
  const width = bounded(rect.width, 24, board.width);
  const height = bounded(rect.height, 24, board.height);
  return { x: bounded(rect.x, 0, board.width - width), y: bounded(rect.y, 0, board.height - height), width, height };
}

export function resizeCanvas(layout: CanvasLayout, width: number, height: number, sizeMode: CanvasLayout['sizeMode']): CanvasLayout {
  const board = { width: bounded(width, layoutLimits.width.min, layoutLimits.width.max),
    height: bounded(height, layoutLimits.height.min, layoutLimits.height.max) };
  const sx = board.width / layout.width;
  const sy = board.height / layout.height;
  return { ...layout, ...board, sizeMode, nodes: layout.nodes.map((node) => ({
    ...node,
    rect: clampRect({ x: node.rect.x * sx, y: node.rect.y * sy, width: node.rect.width * sx, height: node.rect.height * sy }, board),
  })) };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnly(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every(key => keys.includes(key));
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function inRange(value: unknown, limits: { min: number; max: number }) {
  return integer(value, limits.min, limits.max);
}

const color = (value: unknown) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const assetId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(value);

export const textWeights = [400, 500, 600, 700, 800] as const;

function validStyle(value: unknown) {
  return record(value) && hasOnly(value, ['family', 'size', 'color', 'bold', 'shadow', 'underline', 'spacing', 'weight']) &&
    (value.family === 'system' || value.family === 'sans' || value.family === 'serif') &&
    inRange(value.size, layoutLimits.textSize) && color(value.color) &&
    (value.weight === undefined || textWeights.some(weight => weight === value.weight)) &&
    typeof value.bold === 'boolean' && typeof value.shadow === 'boolean' &&
    typeof value.underline === 'boolean' && typeof value.spacing === 'number' &&
    value.spacing >= layoutLimits.spacing.min && value.spacing <= layoutLimits.spacing.max &&
    Number.isInteger(value.spacing / layoutLimits.spacing.step);
}

function validOptions(value: unknown) {
  return record(value) && hasOnly(value, ['chart', 'danmakuStyle', 'speed', 'inputStyle', 'sidebarStyle', 'menu', 'composite', 'botOverlay', 'presenceLayout']) &&
    (value.chart === undefined || ['bar', 'ring', 'percent'].some(option => option === value.chart)) &&
    (value.danmakuStyle === undefined || ['text', 'bubble', 'outline'].some(option => option === value.danmakuStyle)) &&
    (value.speed === undefined || ['slow', 'normal', 'fast'].some(option => option === value.speed)) &&
    (value.inputStyle === undefined || ['rounded', 'pill', 'underline'].some(option => option === value.inputStyle)) &&
    (value.sidebarStyle === undefined || ['icons', 'text', 'cards'].some(option => option === value.sidebarStyle)) &&
    (value.composite === undefined || typeof value.composite === 'boolean') &&
    (value.botOverlay === undefined || typeof value.botOverlay === 'boolean') &&
    (value.presenceLayout === undefined || value.presenceLayout === 'two-row') &&
    (value.menu === undefined || (Array.isArray(value.menu) && new Set(value.menu).size === value.menu.length &&
      value.menu.every(item => typeof item === 'string' && Object.hasOwn(mobileMenuLabels, item))));
}

function validNode(value: unknown, width: number, height: number): value is LayoutNode {
  if (!record(value) || !hasOnly(value, ['id', 'enabled', 'rect', 'text', 'style', 'options']) ||
      typeof value.id !== 'string' || !Object.hasOwn(moduleLabels, value.id)) return false;
  const rect = value.rect;
  return typeof value.enabled === 'boolean' && typeof value.text === 'string' &&
    value.text.length <= layoutLimits.textLength && (Object.hasOwn(staticText, value.id) || value.text === '') &&
    record(rect) && hasOnly(rect, ['x', 'y', 'width', 'height']) &&
    integer(rect.width, 24, width) && integer(rect.height, 24, height) &&
    integer(rect.x, 0, width - rect.width) && integer(rect.y, 0, height - rect.height) &&
    validStyle(value.style) && validOptions(value.options);
}

export function isCanvasLayout(value: unknown, surface: Surface): value is CanvasLayout {
  if (!record(value) || !hasOnly(value, ['width', 'height', 'sizeMode', 'background', 'nodes', 'courseQueue', 'activeCourseId', 'decorations', 'template', 'scheme'])) return false;
  const { width, height, sizeMode, background, nodes, courseQueue, activeCourseId, decorations, template, scheme } = value;
  if (!integer(width, layoutLimits.width.min, layoutLimits.width.max) ||
      !integer(height, layoutLimits.height.min, layoutLimits.height.max) ||
      (sizeMode !== 'custom' && !(sizeMode === 'preset' && layoutPresets[surface].some(p => p.width === width && p.height === height)))) return false;
  if (!record(background) || !hasOnly(background, ['color', 'assetId']) || !color(background.color) ||
      (background.assetId !== null && !assetId(background.assetId))) return false;
  const ids = Object.keys(surface === 'display' ? displayRects : mobileRects);
  if (!Array.isArray(nodes) || nodes.length !== ids.length ||
      !nodes.every(node => validNode(node, width, height) && ids.includes(node.id)) ||
      new Set(nodes.map(node => node.id)).size !== nodes.length) return false;
  if (!Array.isArray(courseQueue) || !courseQueue.every(assetId) || new Set(courseQueue).size !== courseQueue.length ||
      (courseQueue.length ? !assetId(activeCourseId) || !courseQueue.includes(activeCourseId) : activeCourseId !== null)) return false;
  if (!record(decorations) || !hasOnly(decorations, ['frames', 'radius', 'dividers']) ||
      typeof decorations.frames !== 'boolean' || !inRange(decorations.radius, layoutLimits.radius)) return false;
  const dividers = decorations.dividers;
  return record(dividers) && hasOnly(dividers, ['enabled', 'color', 'width', 'style']) &&
    typeof dividers.enabled === 'boolean' && color(dividers.color) && inRange(dividers.width, layoutLimits.dividerWidth) &&
    (dividers.style === 'solid' || dividers.style === 'dashed') &&
    (template === null || template === 'content' || template === 'interaction' || template === 'balanced') &&
    (scheme === undefined || scheme === 'standard' || scheme === 'speech' || scheme === 'custom');
}

/** 现场同学两行版：旧节点高度不足 150 时一次性增高到默认高度（大屏 190 / 手机 130），保持底边不动。 */
const presenceTwoRow = { minHeight: 150, display: { height: 190 }, mobile: { height: 130 } } as const;

/**
 * 旧版布局兼容：按当前模块清单补齐缺失节点（默认关闭、落在默认坐标）。
 * 历史会议布局缺少后上线的模块时，读取即补齐，写入后保留。
 * 旧布局中独立的「举手发言 / 在线同学」两个节点合并为一个「现场同学」节点：
 * 任一原节点开启则新节点开启；沿用已启用节点的矩形/样式（都未启用则取「在线同学」或默认样式）。
 * 现场同学从单行改为两行版后，旧节点（无 presenceLayout 标记且高度不足 150）一次性增高并写入标记；
 * 之后用户手动调整的尺寸原样保留。
 */
export function ensureLayoutNodes(layout: CanvasLayout, surface: Surface): CanvasLayout {
  const rects: Partial<Record<LayoutModuleId, Coordinates>> = surface === 'mobile' ? mobileRects : displayRects;
  const ids = Object.keys(rects) as LayoutModuleId[];
  const rawNodes = Array.isArray(layout.nodes) ? layout.nodes : [];
  const legacy = rawNodes.filter(node => String(node?.id) === 'raise' || String(node?.id) === 'online');
  const hasPresence = rawNodes.some(node => String(node?.id) === 'presence');
  // 不在当前模块清单里的旧节点（含 raise / online）先过滤掉。
  const nodes = rawNodes.filter(node => ids.includes(node.id));
  if (legacy.length && !hasPresence) {
    const enabledLegacy = legacy.find(node => String(node.id) === 'online' && node.enabled)
      ?? legacy.find(node => node.enabled);
    const source = enabledLegacy ?? legacy.find(node => String(node.id) === 'online') ?? legacy[0];
    const [x, y, width, height] = rects.presence as Coordinates;
    nodes.push({
      id: 'presence',
      enabled: legacy.some(node => node.enabled),
      rect: source?.rect ?? { x, y, width, height },
      text: '',
      style: source?.style ?? { family: 'system', size: 36, color: '#1d2129', bold: false,
        shadow: false, underline: false, spacing: 0, weight: 500 },
      options: {},
    });
  }
  const existing = new Set(nodes.map(node => node.id));
  const missing = ids.filter(id => !existing.has(id));
  const stale = rawNodes.length !== nodes.length;
  const added = missing.map((id): LayoutNode => {
    const [x, y, width, height] = rects[id] as Coordinates;
    return { id, enabled: false, rect: { x, y, width, height }, text: '',
      style: { family: 'system', size: id === 'title' ? 64 : id === 'captions' ? 44 : 36,
        color: '#1d2129', bold: false, shadow: false, underline: false, spacing: 0, weight: 500 },
      options: defaultOptions(id) };
  });
  const targetHeight = surface === 'display' ? presenceTwoRow.display.height : presenceTwoRow.mobile.height;
  let upgradedPresence = false;
  let disabledRetired = false;
  const nextNodes = [...nodes, ...added].map((node): LayoutNode => {
    // 已下线模块（实时字幕 / 互动弹幕 / 实时互动数据）：大屏读取时一律关闭，历史布局无需写库迁移。
    if (surface === 'display' && isRetiredDisplayModule(node.id)) {
      if (!node.enabled) return node;
      disabledRetired = true;
      return { ...node, enabled: false };
    }
    if (node.id !== 'presence' || node.options?.presenceLayout === 'two-row') return node;
    if (node.rect.height >= presenceTwoRow.minHeight) return node;
    upgradedPresence = true;
    const height = Math.min(Math.max(node.rect.height, targetHeight), layout.height);
    const bottom = Math.min(node.rect.y + node.rect.height, layout.height);
    const y = Math.max(0, Math.min(bottom - height, layout.height - height));
    return { ...node, rect: { ...node.rect, y, height }, options: { ...node.options, presenceLayout: 'two-row' } };
  });
  if (!legacy.length && !missing.length && !stale && !upgradedPresence && !disabledRetired) return layout;
  return { ...layout, nodes: nextNodes };
}

/**
 * 旧快照排版升级：只升级仍停留在旧默认值（28 / 标题 48 / 字幕 34、无 weight、深灰绿 #242923）
 * 的节点，改为新默认（36 / 64 / 44、字重 500），用户已自定样式原样保留。
 */
export function upgradeLegacyTypography(layout: CanvasLayout): CanvasLayout {
  let changed = false;
  const nodes = layout.nodes.map((node) => {
    const style = node.style;
    if (style.weight !== undefined) return node;
    const legacySize = node.id === 'title' ? 48 : node.id === 'captions' ? 34 : 28;
    const legacyDefault = style.family === 'system' && style.color.toLowerCase() === '#242923' &&
      style.size === legacySize && !style.bold && !style.shadow && !style.underline && style.spacing === 0;
    if (!legacyDefault) return node;
    changed = true;
    // 字号变大后，旧默认的标题 / 弹幕框高度不再够用；只修正仍为旧默认几何的框。
    let rect = node.rect;
    if (node.id === 'title' && rect.height === 72 && rect.width === 1250) rect = { ...rect, y: 34, height: 92 };
    if (node.id === 'danmaku' && rect.height === 48 && rect.width === 1760) rect = { ...rect, y: 996, height: 72 };
    return { ...node, rect, style: { ...style, size: node.id === 'title' ? 64 : node.id === 'captions' ? 44 : 36,
      color: '#1d2129', weight: 500 } };
  });
  return changed ? { ...layout, nodes } : layout;
}
