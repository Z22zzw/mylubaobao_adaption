import { Button, IconButton, Select } from '../../components/ui/controls.tsx';
import { Icon } from '../../components/ui/icon.tsx';
import type { MeetingRecording } from '../meeting/use-meeting-recording.ts';

export type StageGuideStep = 'mic' | 'fullscreen';

/**
 * 讲台引导式设置：分步完成「选麦克风 → 进入全屏」。
 * 点击遮罩不触发全屏，仅由卡片按钮进入；按 M / F 等全局快捷键始终可用。
 * 居中轻卡片：步骤眉题 + 图标锚点 + 进度条 + 状态行；无遮罩、非弹窗。
 */
export function StageGuide({ step, recording, meetingId, error = '', onNext, onFullscreen, onSkip, onBack }: {
  step: StageGuideStep;
  recording: MeetingRecording;
  meetingId: string;
  /** 全屏请求失败时的原因，直接写在引导卡片里（不另出提示条）。 */
  error?: string;
  onNext: () => void;
  onFullscreen: () => void;
  onSkip: () => void;
  /** 全屏步骤返回上一步重新选麦克风（可选）。 */
  onBack?: () => void;
}) {
  const devices = recording.devices;
  const selected = devices?.find(device => device.id === recording.deviceId);
  const currentLabel = selected?.label ?? (recording.deviceId ? '已选麦克风' : '尚未选择麦克风');
  const statusText = recording.listing ? '正在读取麦克风…' : currentLabel;
  const stepNo = step === 'mic' ? 1 : 2;

  return (
    <div className="stage-guide-dock">
      <div className="stage-guide" role="region" aria-label="讲台设置引导" data-step={step}>
        <div className="stage-guide-head">
          <span className="stage-guide-icon" aria-hidden="true">
            <Icon name={step === 'mic' ? 'mic' : 'expand'} />
          </span>
          <div className="stage-guide-heading">
            <p className="stage-guide-step">第 {stepNo} 步，共 2 步</p>
            <p className="stage-guide-title">{step === 'mic' ? '选择麦克风' : '进入全屏放映'}</p>
          </div>
          <span className="stage-guide-progress" aria-hidden="true">
            <i data-active={step === 'mic'} />
            <i data-active={step === 'fullscreen'} />
          </span>
        </div>
        {step === 'mic' ? (
          <>
            <p className="stage-guide-note">讲台用这个麦克风实时记录讲课内容。</p>
            <div className="stage-guide-field">
              <span className="stage-guide-label">麦克风</span>
              {devices === null ? (
                <Button className="stage-guide-pick" icon="mic" disabled={recording.listing}
                  onClick={() => recording.listDevices(meetingId)}>
                  {recording.listing ? '正在读取…' : '选择麦克风'}
                </Button>
              ) : (
                <div className="stage-guide-row">
                  <Select aria-label="麦克风" value={selected ? recording.deviceId ?? '' : ''} title={currentLabel}
                    disabled={recording.listing || !devices.length}
                    onChange={event => recording.selectDevice(meetingId, event.currentTarget.value || null)}>
                    <option value="">{devices.length ? '请选择麦克风' : '未发现麦克风'}</option>
                    {devices.map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
                  </Select>
                  <IconButton icon="refresh" label="刷新麦克风" className="stage-guide-refresh"
                    disabled={recording.listing} onClick={() => recording.listDevices(meetingId)} />
                </div>
              )}
            </div>
            <p className="stage-guide-status" data-state={recording.deviceId ? 'ok' : 'idle'} role="status">
              <i aria-hidden="true" /><span title={currentLabel}>{statusText}</span>
            </p>
            {recording.error && <p className="stage-guide-error" role="alert">{recording.error}</p>}
            <div className="stage-guide-actions">
              <div className="stage-guide-links">
                <button type="button" className="stage-guide-link" onClick={onSkip}>稍后设置</button>
              </div>
              <Button variant="primary" disabled={!recording.deviceId} onClick={onNext}>下一步</Button>
            </div>
          </>
        ) : (
          <>
            <p className="stage-guide-note">全屏后隐藏浏览器栏与鼠标指针，只保留讲台画面。</p>
            <div className="stage-guide-keys" aria-hidden="true">
              <span><kbd>F</kbd>切换全屏</span>
              <span><kbd>Esc</kbd>退出全屏</span>
            </div>
            {error && <p className="stage-guide-error" role="alert">{error}</p>}
            <div className="stage-guide-actions">
              <div className="stage-guide-links">
                {onBack && <button type="button" className="stage-guide-link" onClick={onBack}>返回上一步</button>}
                <button type="button" className="stage-guide-link" onClick={onSkip}>暂不全屏</button>
              </div>
              <Button variant="primary" icon="expand" onClick={onFullscreen}>进入全屏</Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
