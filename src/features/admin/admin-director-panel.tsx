import { useEffect, useState } from 'react';
import { Button, Field, Switch } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import type { Asset } from '../../contracts/assets.ts';
import { isCompositeScheme, isRetiredDisplayModule, moduleLabels } from '../../contracts/layout.ts';
import type { CanvasLayout, DynamicTextId, LayoutModuleId } from '../../contracts/layout.ts';
import { breakCountdownLimits, countdownLimits, formatCountdown } from '../../contracts/meeting.ts';
import type { CountdownOperation, DisplayOverrides, MeetingPhase, MeetingSnapshot } from '../../contracts/meeting.ts';
import { CanvasProperties, ModuleSettings, SmartLayoutProperties, UnifiedTypographyProperties, type SavedSchemeChoice } from '../meeting/layout-inspector.tsx';
import { MinutesDiagnosticsLine } from '../meeting/minutes-diagnostics.tsx';
import { MeetingInfoFields } from '../meeting/meeting-info-fields.tsx';

const minuteMs = 60_000;
const minMinutes = countdownLimits.min / minuteMs;
const maxMinutes = countdownLimits.max / minuteMs;
const minBreakMinutes = breakCountdownLimits.min / minuteMs;
const maxBreakMinutes = breakCountdownLimits.max / minuteMs;

/** 倒计时命令参数：至少提供一项，由服务端按当前阶段生效。 */
export type CountdownOptions = { durationMs?: number; breakDurationMs?: number };

function CountdownStepper({ label, inputLabel, minusLabel, plusLabel, valueMs, min, max, disabled, onCommit }: {
  label: string;
  inputLabel: string;
  minusLabel: string;
  plusLabel: string;
  valueMs: number;
  min: number;
  max: number;
  disabled: boolean;
  onCommit: (ms: number) => void;
}) {
  const valueMinutes = valueMs / minuteMs;
  const [draft, setDraft] = useState(String(valueMinutes));
  useEffect(() => { setDraft(String(valueMs / minuteMs)); }, [valueMs]);

  function parsed() {
    const value = Number(draft);
    return draft.trim() !== '' && Number.isFinite(value) ? value : valueMinutes;
  }

  function commit() {
    if (draft.trim() === '') {
      setDraft(String(valueMinutes));
      return;
    }
    const value = Number(draft);
    if (!Number.isFinite(value)) {
      setDraft(String(valueMinutes));
      return;
    }
    const ms = Math.round(Math.min(max, Math.max(min, value)) * minuteMs);
    if (ms === valueMs) {
      setDraft(String(valueMinutes));
      return;
    }
    setDraft(String(ms / minuteMs));
    onCommit(ms);
  }

  function step(delta: number) {
    if (disabled) return;
    const next = Math.round(Math.min(max, Math.max(min, parsed() + delta)) * 100) / 100;
    const ms = Math.round(next * minuteMs);
    setDraft(String(next));
    if (ms !== valueMs) onCommit(ms);
  }

  const currentMinutes = parsed();

  return (
    <div className="console-stepper-row">
      <span className="console-stepper-label">{label}</span>
      <div className="console-stepper" role="group" aria-label={label}>
        <button type="button" className="console-step-btn" aria-label={minusLabel}
          disabled={disabled || currentMinutes <= min} onClick={() => step(-1)}>−</button>
        <Field className="console-step-input" aria-label={inputLabel} type="number"
          min={min} max={max} step="any" value={draft} disabled={disabled}
          onChange={event => setDraft(event.currentTarget.value)} onBlur={commit}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }} />
        <button type="button" className="console-step-btn" aria-label={plusLabel}
          disabled={disabled || currentMinutes >= max} onClick={() => step(1)}>+</button>
        <span className="console-stepper-unit">分钟</span>
      </div>
    </div>
  );
}

/**
 * 控台「现场」：本场唯一操作台，单列排布——
 * 本场信息（主题 / 演讲人）→ 倒计时（上课时长 + 课间休息）→ 模块显示（行内展开设置）
 * → 画布属性与排版 → 底部统一文字样式。
 * 讲台监看、档位与课件预览条都在中栏（导播台）；演示方案已移除，改动即时生效。
 */
export function AdminDirectorPanel({
  snapshot, layout, assets, phase, remainingMs, overtimeMs, breakRemainingMs, disabled, commandDisabled,
  selected, overrides, uploading, uploadPercent, backgroundError,
  onCountdown, onToggleModule, onSelect,
  onChangeLayout, onMetadata, onBackgroundFile, onOverride,
  savedSchemes, onSaveScheme, onDeleteScheme, schemeBusy, schemeError,
}: {
  snapshot: MeetingSnapshot;
  layout: CanvasLayout;
  assets: Asset[];
  phase: MeetingPhase;
  remainingMs: number;
  overtimeMs: number;
  breakRemainingMs: number;
  disabled: boolean;
  commandDisabled: boolean;
  selected: LayoutModuleId | 'dividers' | null;
  overrides: DisplayOverrides;
  uploading: boolean;
  uploadPercent: number | null;
  backgroundError?: string;
  onCountdown: (operation: CountdownOperation, options?: CountdownOptions) => void;
  onToggleModule: (id: LayoutModuleId, enabled: boolean) => void;
  onSelect: (id: LayoutModuleId | null) => void;
  onChangeLayout: (layout: CanvasLayout) => void;
  onMetadata: (topic: string, speaker: string) => void;
  onBackgroundFile: (file: File) => void;
  onOverride: (module: DynamicTextId, text: string | null) => void;
  savedSchemes?: SavedSchemeChoice[];
  onSaveScheme?: (name: string) => Promise<void>;
  onDeleteScheme?: (id: string) => Promise<void>;
  schemeBusy?: boolean;
  schemeError?: string;
}) {
  const clockNode = layout.nodes.find(node => node.id === 'clock');
  const running = snapshot.countdown.deadlineAt !== null;
  const overtime = overtimeMs > 0;
  const breakEnded = phase === 'paused' && breakRemainingMs <= 0;

  const countdownLabel = phase === 'ended' ? '已结束' : !clockNode?.enabled ? '未显示'
    : phase === 'draft' ? '上课后计时' : phase === 'paused' ? (breakEnded ? '休息结束' : '课间休息')
      : overtime ? '已超时' : running ? '倒计时中' : '已停止';
  const displayedMs = phase === 'paused' ? breakRemainingMs : overtime ? overtimeMs : remainingMs;
  const resetLabel = running ? '重新计时' : phase === 'paused' ? '重置课间' : '重置';

  const compositeActive = isCompositeScheme(layout.scheme) && layout.nodes.some(node => node.id === 'minutes' && node.enabled);
  const backgroundMissing = layout.background.assetId && !assets.some(asset => asset.id === layout.background.assetId && asset.available);

  return (
    <div className="admin-console">
      <section className="console-section" aria-label="本场信息">
        <div className="console-heading-row">
          <h3 className="console-heading">本场信息</h3>
        </div>
        <MeetingInfoFields snapshot={snapshot} disabled={commandDisabled || phase === 'ended'} onMetadata={onMetadata} />
      </section>

      <section className="console-section" aria-label="倒计时控制">
        <div className="console-heading-row">
          <h3 className="console-heading">倒计时</h3>
          <Switch label="显示倒计时" checked={!!clockNode?.enabled} disabled={disabled}
            onChange={enabled => onToggleModule('clock', enabled)} />
        </div>
        <div className="console-countdown" data-overtime={overtime || undefined}>
          <div className="console-timer">
            <strong>{formatCountdown(displayedMs)}</strong>
            <span className="console-timer-state">{countdownLabel}</span>
          </div>
          <div className="console-steppers">
            <CountdownStepper label="上课时长" inputLabel="上课时长（分钟）" minusLabel="减少一分钟" plusLabel="增加一分钟"
              valueMs={snapshot.countdown.durationMs} min={minMinutes} max={maxMinutes} disabled={disabled}
              onCommit={ms => onCountdown('configure', { durationMs: ms })} />
            <CountdownStepper label="课间休息" inputLabel="课间休息时长（分钟）" minusLabel="减少课间休息一分钟" plusLabel="增加课间休息一分钟"
              valueMs={snapshot.countdown.breakDurationMs} min={minBreakMinutes} max={maxBreakMinutes} disabled={disabled}
              onCommit={ms => onCountdown('configure', { breakDurationMs: ms })} />
            <div className="console-stepper-row console-stepper-actions">
              <Button disabled={disabled} onClick={() => onCountdown('reset')}>{resetLabel}</Button>
            </div>
          </div>
        </div>
      </section>

      <section className="console-section" aria-label="模块显示">
        <div className="console-heading-row">
          <h3 className="console-heading">模块显示</h3>
          <span className="console-heading-note">点模块名展开设置</span>
        </div>
        <ul className="console-modules">
          {layout.nodes.filter(node => node.id !== 'qr' && !isRetiredDisplayModule(node.id)).map(node => {
            const compositeChild = compositeActive && ['title', 'clock', 'questions'].includes(node.id);
            const open = node.id !== 'course' && selected === node.id;
            return (
              <li key={node.id} className="console-module" data-open={open}>
                <div className="console-module-row">
                  {node.id === 'course' ? (
                    <span className="console-module-name console-module-static" title="在讲台下方课件栏选择与添加课件">{moduleLabels[node.id]}</span>
                  ) : (
                    <button type="button" className="console-module-name" aria-expanded={open}
                      title={moduleLabels[node.id] + '设置'} onClick={() => onSelect(open ? null : node.id)}>
                      <span>{moduleLabels[node.id]}</span>
                      <Icon name="chevron" />
                    </button>
                  )}
                  <Switch label={`显示${moduleLabels[node.id]}`} checked={node.enabled} disabled={disabled}
                    onChange={enabled => onToggleModule(node.id, enabled)} />
                </div>
                {open && node.id !== 'course' && (
                  <div className="console-module-settings" role="region" aria-label={moduleLabels[node.id] + '设置'}>
                    <ModuleSettings node={node} surface="display" layout={layout} onChange={onChangeLayout}
                      overrides={overrides} onOverride={onOverride} disabled={disabled}
                      compositeChild={compositeChild} />
                    {node.id === 'minutes' && <MinutesDiagnosticsLine meetingId={snapshot.id} phase={phase} />}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <details className="console-section console-details">
        <summary className="console-details-summary">
          <span>画布属性与排版</span>
          <small>画面比例 · 背景 · 排版模板</small>
          <span className="console-details-chevron"><Icon name="chevron" /></span>
        </summary>
        <div className="console-details-body">
          <CanvasProperties surface="display" layout={layout} onChange={onChangeLayout}
            disabled={disabled} uploading={uploading} uploadPercent={uploadPercent} onBackgroundFile={onBackgroundFile} />
          {backgroundError && <p className="meeting-hint" role="alert">{backgroundError}</p>}
          {backgroundMissing && <p className="meeting-hint">背景文件不可读取，已保留底色。</p>}
          <SmartLayoutProperties layout={layout} surface="display" onChange={onChangeLayout} disabled={disabled}
            savedSchemes={savedSchemes} onSaveScheme={onSaveScheme} onDeleteScheme={onDeleteScheme}
            schemeBusy={schemeBusy} schemeError={schemeError} />
        </div>
      </details>

      <details className="console-section console-details console-typography">
        <summary className="console-details-summary">
          <span>统一文字样式</span>
          <small>作用于全部放映模块</small>
          <span className="console-details-chevron"><Icon name="chevron" /></span>
        </summary>
        <div className="console-details-body">
          <UnifiedTypographyProperties layout={layout} onChange={onChangeLayout} disabled={disabled} />
        </div>
      </details>
    </div>
  );
}
