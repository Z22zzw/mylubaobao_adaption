import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button, Field, IconButton, Segmented, Select, Switch } from '../../components/ui/controls.tsx';
import {
  isDynamicTextId, isForcedLiveText, layoutLimits, layoutPresets, mobileMenuLabels, moduleLabels, resizeCanvas,
} from '../../contracts/layout.ts';
import type {
  CanvasLayout, DynamicTextId, LayoutNode, MobileMenuId, Surface,
} from '../../contracts/layout.ts';
import { uploadLabel } from './upload-progress.ts';
import type { DisplayOverrides } from '../../contracts/meeting.ts';
import { styleWeight, unifyLayoutText } from './layout-tools.ts';
import './layout-inspector.css';

type LayoutProps = {
  surface: Surface;
  layout: CanvasLayout;
  onChange: (layout: CanvasLayout) => void;
  disabled?: boolean;
};

type Choice<T extends string> = readonly [value: T, label: string];

function OptionField<T extends string>({
  label, value, options, onChange, disabled,
}: {
  label: string;
  value: T;
  options: readonly Choice<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      {label}
      <Select aria-label={label} value={value} onChange={(event) => {
        const next = options.find(([option]) => option === event.currentTarget.value);
        if (next) onChange(next[0]);
      }} disabled={disabled}>
        {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
      </Select>
    </label>
  );
}

function ColorInput({
  label, value, onChange, disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Field aria-label={label} className="layout-color-input" type="color" value={value} disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)} />
  );
}

function CustomDimensions({ layout, onChange, disabled }: Omit<LayoutProps, 'surface'>) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const width = Number(form.get('width'));
    const height = Number(form.get('height'));
    if (width !== layout.width || height !== layout.height) {
      onChange(resizeCanvas(layout, width, height, 'custom'));
    }
  }

  return (
    <form className="layout-controls" onSubmit={submit}>
      <div className="layout-pair">
        <label>宽 px <Field type="number" name="width" {...layoutLimits.width} defaultValue={layout.width} required disabled={disabled} /></label>
        <label>高 px <Field type="number" name="height" {...layoutLimits.height} defaultValue={layout.height} required disabled={disabled} /></label>
      </div>
      <div><Button type="submit" disabled={disabled}>应用尺寸</Button></div>
    </form>
  );
}

function BackgroundColor({
  color, onChange, disabled,
}: { color: string; onChange: (color: string) => void; disabled?: boolean }) {
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  return (
    <div className="layout-controls layout-color-section">
      <span>背景颜色</span>
      <div className="layout-color-row">
        <ColorInput label="选择画布背景颜色" value={color} disabled={disabled} onChange={onChange} />
        <Field className="layout-color-hex" defaultValue={color} aria-label="背景十六进制颜色" maxLength={7} spellCheck={false}
          pattern="#[0-9a-fA-F]{6}" disabled={disabled} aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => { if (invalid && event.currentTarget.validity.valid) setInvalid(false); }}
          onBlur={(event) => {
            const input = event.currentTarget;
            if (input.disabled) return;
            if (input.validity.valid) onChange(input.value.toLowerCase());
            else setInvalid(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }} required />
      </div>
      {invalid && <small id={errorId} role="alert">请输入六位十六进制颜色，例如 #fafbf7。</small>}
    </div>
  );
}

export function CanvasProperties({
  surface, layout, onChange, disabled, uploading, uploadPercent, onBackgroundFile,
}: LayoutProps & { uploading: boolean; uploadPercent?: number | null; onBackgroundFile: (file: File) => void }) {
  const filePicker = useRef<HTMLInputElement>(null);
  const color = layout.background.color;
  const presets = layoutPresets[surface];
  const chosenPreset = presets.findIndex(({ width, height }) => width === layout.width && height === layout.height);
  const sizeMode = layout.sizeMode === 'custom' || chosenPreset < 0 ? 'custom' : String(chosenPreset);
  function changeColor(next: string) {
    if (next !== color) onChange({ ...layout, background: { ...layout.background, color: next } });
  }

  return (
    <div className="layout-controls">
      <label>
        画面比例
        <Select aria-label="画面比例" value={sizeMode} disabled={disabled} onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === 'custom') {
            onChange({ ...layout, sizeMode: 'custom' });
          } else {
            const preset = presets[Number(value)];
            if (preset) onChange(resizeCanvas(layout, preset.width, preset.height, 'preset'));
          }
        }}>
          {presets.map(({ width, height, label }, index) => <option key={`${width}x${height}`} value={index}>{label}</option>)}
          <option value="custom">自定义</option>
        </Select>
      </label>
      {sizeMode === 'custom' && (
        <CustomDimensions key={`${surface}:${layout.width}:${layout.height}`} layout={layout} onChange={onChange} disabled={disabled} />
      )}
      <BackgroundColor key={`${surface}:${color}`} color={color} disabled={disabled} onChange={changeColor} />
      <div className="layout-controls">
        <span>背景图片</span>
        <div className="layout-button-row">
          <Button icon="plus" disabled={disabled || uploading} onClick={() => filePicker.current?.click()}>
            {uploading ? uploadLabel(uploadPercent, '正在保存文件…') : layout.background.assetId ? '更换图片' : '选择图片'}
          </Button>
          {layout.background.assetId && (
            <IconButton icon="close" label="移除背景图片" disabled={disabled || uploading}
              onClick={() => onChange({ ...layout, background: { ...layout.background, assetId: null } })} />
          )}
        </div>
        <input ref={filePicker} hidden type="file" accept=".png,.jpg,.jpeg,.gif,.webp" disabled={disabled || uploading} onChange={(event) => {
          const input = event.currentTarget;
          const file = input.files?.[0];
          if (file) onBackgroundFile(file);
          input.value = '';
        }} />
      </div>
    </div>
  );
}

type NodeProps = {
  node: LayoutNode;
  onChange: (node: LayoutNode) => void;
  disabled?: boolean;
};

const danmakuStyles = [['text', '简洁文字'], ['bubble', '圆角气泡'], ['outline', '描边文字']] as const;
const danmakuSpeeds = [['slow', '慢速 · 22 秒'], ['normal', '标准 · 14 秒'], ['fast', '快速 · 8 秒']] as const;
const inputStyles = [['rounded', '圆角矩形'], ['pill', '胶囊'], ['underline', '下划线']] as const;
const sidebarStyles = [['icons', '图标与文字'], ['text', '纯文字'], ['cards', '圆角底色']] as const;

function ModuleOptions({ node, onChange, disabled }: NodeProps) {
  const options = node.options;
  const update = (patch: Partial<LayoutNode['options']>) => onChange({ ...node, options: { ...options, ...patch } });
  switch (node.id) {
    case 'questions':
      return null;
    case 'data':
      // 实时互动数据已下线：不再提供图表样式配置。
      return null;
    case 'danmaku':
      return (
        <>
          <OptionField label="弹幕样式" value={options.danmakuStyle ?? 'text'} options={danmakuStyles} disabled={disabled}
            onChange={(danmakuStyle) => update({ danmakuStyle })} />
          <OptionField label="弹幕速度" value={options.speed ?? 'normal'} options={danmakuSpeeds} disabled={disabled}
            onChange={(speed) => update({ speed })} />
        </>
      );
    case 'mobile-input':
      return (
        <OptionField label="输入框样式" value={options.inputStyle ?? 'rounded'} options={inputStyles} disabled={disabled}
          onChange={(inputStyle) => update({ inputStyle })} />
      );
    case 'mobile-sidebar': {
      const menu = options.menu ?? [];
      const items = Object.entries(mobileMenuLabels) as [MobileMenuId, string][];
      return (
        <>
          <OptionField label="侧边栏样式" value={options.sidebarStyle ?? 'icons'} options={sidebarStyles} disabled={disabled}
            onChange={(sidebarStyle) => update({ sidebarStyle })} />
          <div className="layout-sidebar-options" role="group" aria-label="显示模块">
            <span>显示模块</span>
            {items.map(([item, title]) => (
              <div className="layout-switch-row" key={item}>
                <span>{title}</span>
                <Switch label={`侧边栏显示${title}`} checked={menu.includes(item)} disabled={disabled}
                  onChange={(checked) => update({ menu: checked ? [...menu, item] : menu.filter((id) => id !== item) })} />
              </div>
            ))}
          </div>
        </>
      );
    }
    default:
      return null;
  }
}

function TextEditor({
  label, text, disabled, placeholder, onChange, onRestore,
}: {
  label: string;
  text: string;
  disabled?: boolean;
  placeholder?: string;
  onChange: (text: string) => void;
  onRestore?: () => void;
}) {
  const [value, setValue] = useState(text);
  return (
    <form className="layout-controls" onSubmit={(event) => { event.preventDefault(); onChange(value); }}>
      <label>
        {label}
        <textarea className="field" value={value} disabled={disabled} placeholder={placeholder}
          maxLength={layoutLimits.textLength} onChange={(event) => setValue(event.currentTarget.value)} />
      </label>
      <div className="layout-button-row">
        <Button type="submit" disabled={disabled || value === text}>应用文字</Button>
        {onRestore && <Button disabled={disabled} onClick={onRestore}>恢复实时显示</Button>}
      </div>
    </form>
  );
}

function ModuleText({
  node, surface, onChange, overrides, onOverride, disabled,
}: NodeProps & {
  surface: Surface;
  overrides: DisplayOverrides;
  onOverride: (module: DynamicTextId, text: string | null) => void;
}) {
  const module = node.id;
  if (module === 'mobile-sidebar') return null;
  // 强制实时节点始终显示现场数据，面板不再提供人工显示文字输入。
  if (isDynamicTextId(module) && isForcedLiveText(module)) return null;
  if (isDynamicTextId(module)) {
    const override = overrides[module];
    return (
      <>
        {module === 'captions' && <p className="meeting-hint">{surface === 'display'
          ? '此处只控制大屏是否显示实时字幕与样式；上课并选好麦克风后会自动转写并记录纪要，麦克风与录音在「讲台」设置（按 M）。'
          : '开启后，本场已加入的局域网手机可查看实时字幕。'}</p>}
        <TextEditor key={override ? `override:${override.text}` : 'live'} label="人工显示文字" text={override?.text ?? ''} disabled={disabled}
          placeholder="输入后覆盖当前显示" onChange={(text) => onOverride(module, text)}
          onRestore={override ? () => onOverride(module, null) : undefined} />
      </>
    );
  }
  return (
    <TextEditor key={node.text} label={module === 'mobile-input' ? '占位文字' : '文字'} text={node.text} disabled={disabled}
      onChange={(text) => onChange({ ...node, text })} />
  );
}

const weightOptions = [
  { value: '400', label: '常规' },
  { value: '500', label: '适中' },
  { value: '700', label: '加粗' },
] as const;

const sizePresets = [28, 36, 44, 52] as const;

type TypePatch = { size?: number; weight?: number; color?: string };

/** 紧凑文字样式控件：字号步进 + 字重分段 + 颜色。统一设置与单模块设置共用同一份。 */
function TypeControls({
  size, weight, color, onChange, disabled, label,
}: {
  size: number;
  weight: number;
  color: string;
  onChange: (patch: TypePatch) => void;
  disabled?: boolean;
  label: string;
}) {
  const { min, max } = layoutLimits.textSize;
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  return (
    <div className="type-controls" role="group" aria-label={label}>
      <div className="type-size" role="group" aria-label={label + '字号'}>
        <button type="button" className="type-step" aria-label="减小字号" disabled={disabled || size <= min}
          onClick={() => onChange({ size: clamp(size - 2) })}>−</button>
        <span className="type-size-value" aria-live="polite">{size}<em>px</em></span>
        <button type="button" className="type-step" aria-label="增大字号" disabled={disabled || size >= max}
          onClick={() => onChange({ size: clamp(size + 2) })}>+</button>
      </div>
      <Segmented label={label + '字重'} value={String(weight)} options={weightOptions} disabled={disabled}
        onChange={(value) => onChange({ weight: Number(value) })} />
      <label className="type-color">
        <input type="color" value={color} disabled={disabled} aria-label={label + '颜色'}
          onChange={(event) => onChange({ color: event.currentTarget.value })} />
        <span>{color.toUpperCase()}</span>
      </label>
    </div>
  );
}

/** 汇总当前全部模块的基准字号 / 字重 / 颜色，取出现最多的值。 */
function summarizeTypography(layout: CanvasLayout) {
  const nodes = layout.nodes.filter(node => node.id !== 'course');
  const mode = <T,>(values: T[]): T => {
    const counts = new Map<T, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? values[0];
  };
  const baseNodes = nodes.filter(node => node.id !== 'title' && node.id !== 'captions');
  return {
    size: mode((baseNodes.length ? baseNodes : nodes).map(node => node.style.size)),
    weight: mode(nodes.map(node => styleWeight(node.style))),
    color: mode(nodes.map(node => node.style.color)),
  };
}

function ModuleTypography({ node, onChange, disabled, label }: {
  node: LayoutNode; onChange: (node: LayoutNode) => void; disabled?: boolean; label: string;
}) {
  const style = node.style;
  const weight = styleWeight(style);
  return (
    <details className="layout-node-type">
      <summary>文字样式<em>{style.size}px · {weightOptions.find(option => Number(option.value) === weight)?.label ?? weight}</em></summary>
      <TypeControls size={style.size} weight={weight} color={style.color} disabled={disabled} label={label + '文字样式'}
        onChange={(patch) => {
          const nextWeight = patch.weight ?? weight;
          onChange({ ...node, style: { ...style, ...patch, weight: nextWeight, bold: nextWeight >= 600 } });
        }} />
    </details>
  );
}

/** 统一文字样式：作用于全部放映模块，固定放在控台现场页底部。 */
export function UnifiedTypographyProperties({ layout, onChange, disabled }: Omit<LayoutProps, 'surface'>) {
  const summary = summarizeTypography(layout);
  return (
    <div className="layout-typography" role="group" aria-label="统一文字样式">
      <div className="layout-typography-head">
        <strong>统一文字样式</strong>
        <span>作用于全部放映模块</span>
      </div>
      <TypeControls size={summary.size} weight={summary.weight} color={summary.color} disabled={disabled}
        label="统一文字" onChange={(patch) => {
          onChange(unifyLayoutText(layout, {
            size: patch.size ?? summary.size,
            weight: patch.weight ?? summary.weight,
            color: patch.color ?? summary.color,
          }));
        }} />
      <div className="type-presets" role="group" aria-label="快捷字号">
        {sizePresets.map(size => (
          <button key={size} type="button" aria-pressed={summary.size === size} disabled={disabled}
            onClick={() => onChange(unifyLayoutText(layout, { size, weight: summary.weight, color: summary.color }))}>
            {size}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 单个放映模块的行内设置：模块专属选项、文字与文字样式。 */
export function ModuleSettings({
  node, surface, layout, onChange, overrides, onOverride, disabled, compositeChild = false,
}: {
  node: LayoutNode;
  surface: Surface;
  layout: CanvasLayout;
  onChange: (layout: CanvasLayout) => void;
  overrides: DisplayOverrides;
  onOverride: (module: DynamicTextId, text: string | null) => void;
  disabled?: boolean;
  /** standard 整卡中的标题 / 倒计时 / 高频问题共用整卡样式，不再单独开放文字样式。 */
  compositeChild?: boolean;
}) {
  const update = (next: LayoutNode) => onChange({ ...layout, nodes: layout.nodes.map(entry => entry.id === node.id ? next : entry) });
  const hasOwnType = !compositeChild && node.id !== 'mobile-sidebar';
  return (
    <div className="layout-module-settings">
      <ModuleOptions node={node} onChange={update} disabled={disabled} />
      <ModuleText node={node} surface={surface} onChange={update} overrides={overrides} onOverride={onOverride} disabled={disabled} />
      {hasOwnType && <ModuleTypography node={node} onChange={update} disabled={disabled} label={moduleLabels[node.id]} />}
    </div>
  );
}

function SavedLayoutArt() {
  return (
    <svg className="layout-choice-art" viewBox="0 0 64 36" aria-hidden="true">
      <rect x="6" y="3" width="52" height="30" rx="4" />
      <path d="M11 8h18v8H11zm24 3h18v8H35zM11 21h18v7H11zm24 0h18v7H35z" />
    </svg>
  );
}

function NewLayoutArt() {
  return (
    <svg className="layout-choice-art" viewBox="0 0 64 36" aria-hidden="true">
      <rect x="6" y="3" width="52" height="30" rx="4" />
      <path d="M32 12v12M26 18h12" />
    </svg>
  );
}

export type SavedSchemeChoice = { id: string; name: string; layout: CanvasLayout };

const maxSavedSchemes = 12;

type SmartLayoutPropertiesProps = LayoutProps & {
  savedSchemes?: SavedSchemeChoice[];
  onSaveScheme?: (name: string) => Promise<void>;
  onDeleteScheme?: (id: string) => Promise<void>;
  schemeBusy?: boolean;
  schemeError?: string;
};

export function SmartLayoutProperties({
  layout, surface, onChange, disabled,
  savedSchemes = [], onSaveScheme, onDeleteScheme, schemeBusy, schemeError,
}: SmartLayoutPropertiesProps) {
  const [naming, setNaming] = useState(false);
  const [schemeName, setSchemeName] = useState('');
  const activeSaved = savedSchemes.find(item => JSON.stringify(item.layout) === JSON.stringify(layout));

  function update(next: CanvasLayout) { onChange(next); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!onSaveScheme || !schemeName.trim()) return;
    try {
      await onSaveScheme(schemeName.trim());
      setSchemeName('');
      setNaming(false);
    } catch { /* 错误由上层 schemeError 呈现，保留输入方便改名重试 */ }
  }

  return (
    <div className="layout-controls" key={surface}>
      <div className="layout-choice-cards" role="group" aria-label="放映方案">
        {savedSchemes.map(item => (
          <div className="layout-choice-wrap" key={item.id}>
            <Button className="layout-choice" aria-pressed={activeSaved?.id === item.id}
              disabled={disabled || schemeBusy} onClick={() => update(item.layout)}>
              <SavedLayoutArt />
              <span className="layout-choice-name">{item.name}</span>
            </Button>
            {onDeleteScheme && (
              <IconButton className="layout-scheme-delete" icon="trash" label={'删除方案 ' + item.name}
                title="删除方案" disabled={disabled || schemeBusy} onClick={() => void onDeleteScheme(item.id)} />
            )}
          </div>
        ))}
        {onSaveScheme && (naming
          ? <form className="layout-scheme-form" onSubmit={submit}>
              <Field aria-label="布局名称" placeholder="输入布局名称" value={schemeName} maxLength={24} required
                disabled={disabled || schemeBusy} onChange={event => setSchemeName(event.currentTarget.value)} />
              <Button type="submit" disabled={disabled || schemeBusy || !schemeName.trim()}>保存</Button>
              <Button type="button" disabled={schemeBusy} onClick={() => { setNaming(false); setSchemeName(''); }}>取消</Button>
            </form>
          : <Button className={savedSchemes.length ? 'layout-choice layout-choice-new' : 'layout-choice layout-choice-new layout-choice-new-full'}
              disabled={disabled || schemeBusy || savedSchemes.length >= maxSavedSchemes}
              title={savedSchemes.length >= maxSavedSchemes ? `最多保存 ${maxSavedSchemes} 个布局` : '保存当前布局为新方案'}
              onClick={() => setNaming(true)}>
              <NewLayoutArt /><span>新建布局</span>
            </Button>)}
      </div>
      {schemeError && <p className="meeting-hint" role="alert">{schemeError}</p>}
    </div>
  );
}
