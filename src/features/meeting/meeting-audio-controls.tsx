import { useState } from 'react';
import { Button, Select } from '../../components/ui/controls.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import type { MeetingSnapshot } from '../../contracts/meeting.ts';
import type { MeetingRecording } from './use-meeting-recording.ts';

/**
 * 讲台 M 面板的采音区（极简）：只保留状态行、录音设备行与异常时的重试/接管。
 * 录音与转写随控台「上课」自动开始、「下课 / 结束课程」自动停止，不再提供人工开关。
 */
export function MeetingAudioControls({ recording, snapshot }: {
  recording: MeetingRecording;
  snapshot: MeetingSnapshot;
}) {
  const [takingOver, setTakingOver] = useState<'recording' | 'captions' | null>(null);
  const phase = snapshot.phase;
  const running = phase === 'running';
  const state = recording.status?.meetingId === snapshot.id ? recording.status : null;
  const captions = recording.captions?.meetingId === snapshot.id ? recording.captions : null;
  const otherRecording = state?.owned === false && (state.status === 'recording' || state.status === 'paused');
  const otherCaptions = captions?.owned === false && (captions.status === 'starting' || captions.status === 'active' || captions.status === 'finishing');
  const otherWindow = otherRecording || otherCaptions;
  const recordingOn = recording.capturing || recording.opening || (state?.owned && state.status === 'paused');
  const captionsOn = recording.captionsEnabled || recording.captionOpening;
  const captionError = phase === 'running' || phase === 'draft'
    ? (recording.captionError || (recording.captionOpening ? '' : captions?.error ?? '')) : '';
  const errorText = phase === 'paused' || phase === 'ended' ? '' : [recording.error, captionError].filter(Boolean).join(' ');
  const devices = recording.devices;
  const selectedDevice = devices?.find(device => device.id === recording.deviceId);
  const saving = recording.saving || recording.captionSaving;
  // 采音/转写运行中只读显示设备名；待上课、课间休息或尚未采音时可选择/刷新。
  const canChoose = phase !== 'ended' && !recordingOn && !captionsOn && !otherWindow && !saving && !recording.listing;
  const deviceLabel = selectedDevice?.label ?? (recording.deviceId ? '已选麦克风' : '未选择麦克风');
  const busy = saving || recording.takingOver;

  let tone: 'idle' | 'ok' | 'warn' = 'idle';
  let statusText = '已结束';
  if (phase === 'draft') statusText = '待上课';
  else if (phase === 'paused') statusText = '课间休息';
  else if (running) {
    if (!recording.deviceId) { tone = 'warn'; statusText = '未选择麦克风'; }
    else if (otherWindow) { tone = 'warn'; statusText = '另一台讲台正在采音'; }
    else if (recording.error) { tone = 'warn'; statusText = '录音异常'; }
    else if (recording.opening) statusText = '正在连接麦克风…';
    else if (recordingOn) { tone = 'ok'; statusText = captionsOn && !captionError ? '录音中 · 转写中' : '录音中'; }
    else if (captionError) { tone = 'warn'; statusText = '转写异常'; }
    else if (captionsOn || captions?.status === 'active') { tone = 'ok'; statusText = '转写中'; }
    else statusText = '准备录音';
  }

  return (
    <div className="stage-capture">
      <div className="stage-status-row">
        <p className="stage-status" role={tone === 'warn' && running ? 'alert' : 'status'}>
          <span className="stage-status-dot" data-tone={tone} />
          {statusText}
        </p>
        {running && captionError && !otherWindow && (
          <button type="button" className="stage-link" onClick={() => recording.startCaptions(snapshot.id)}>重试</button>
        )}
        {running && otherWindow && !busy && (
          <button type="button" className="stage-link" onClick={() => setTakingOver(otherRecording ? 'recording' : 'captions')}>接管</button>
        )}
      </div>
      {errorText && <p className="stage-error-line" role="alert" title={errorText}>{errorText}</p>}
      {phase !== 'ended' && (
        <div className="stage-mic-row">
          {canChoose && devices !== null && devices.length > 0 ? (
            <>
              <Select className="stage-mic-select" aria-label="麦克风" value={selectedDevice?.id ?? ''}
                disabled={recording.listing} title={deviceLabel}
                onChange={event => recording.selectDevice(snapshot.id, event.currentTarget.value || null)}>
                <option value="">选择麦克风</option>
                {devices.map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
              </Select>
              <button type="button" className="stage-link" disabled={recording.listing}
                onClick={() => recording.listDevices(snapshot.id)}>刷新</button>
            </>
          ) : (
            <>
              <span className="stage-mic-name" title={deviceLabel}>{deviceLabel}</span>
              {canChoose && (
                <button type="button" className="stage-link" disabled={recording.listing}
                  onClick={() => recording.listDevices(snapshot.id)}>
                  {devices === null ? '选择麦克风' : '刷新'}
                </button>
              )}
            </>
          )}
        </div>
      )}
      <Dialog label="接管麦克风" open={takingOver !== null} busy={recording.takingOver}
        onDismiss={() => setTakingOver(null)}>
        {takingOver && <>
          <p>另一台讲台会被立刻断开，录音可能留下缺口。</p>
          <div className="stage-actions">
            <Button data-dialog-initial-focus disabled={recording.takingOver} onClick={() => setTakingOver(null)}>取消</Button>
            <Button variant="primary" disabled={recording.takingOver} onClick={() => {
              const mode = takingOver;
              setTakingOver(null);
              void recording.takeover(snapshot.id, mode);
            }}>
              {recording.takingOver ? '正在接管…' : '接管'}
            </Button>
          </div>
        </>}
      </Dialog>
    </div>
  );
}
