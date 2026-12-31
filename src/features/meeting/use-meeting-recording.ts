import { useEffect, useState } from 'react';
import { captionLimits, type CaptionState } from '../../contracts/captions.ts';
import type { MeetingSnapshot } from '../../contracts/meeting.ts';
import { recordingLimits, type RecordingStatus } from '../../contracts/recording.ts';
import { captionApi, meetingApi, meetingErrorText, MeetingRequestError, recordingApi } from './meeting-api.ts';
import { RecordingBatch } from './recording-batch.ts';
import { listRecordingDevices, openRecordingCapture, recordingCaptureError, type RecordingCapture, type RecordingDevice } from './recording-capture.ts';
import { UploadQueue } from './upload-queue.ts';
import { recallAudioDevice, rememberAudioDevice } from './audio-device-selection.ts';

type Meeting = Pick<MeetingSnapshot, 'id' | 'phase'>;
type Mode = 'recording' | 'captions';
type RecordingSink = {
  mode: 'recording'; meetingId: string; generation: number; clockOffset: number; queue: UploadQueue;
  batch: RecordingBatch; initialGapMs: number | null;
};
type CaptionSink = {
  mode: 'captions'; meetingId: string; sessionId: string; clockOffset: number; queue: UploadQueue;
  readyAt: number; nextStartedAt: number | null;
};
type Sink = RecordingSink | CaptionSink;
type RecordingView = {
  status: RecordingStatus | null;
  captions: CaptionState | null;
  devices: RecordingDevice[] | null;
  deviceId: string | null;
  listing: boolean;
  capturing: boolean;
  opening: boolean;
  saving: boolean;
  error: string;
  captionsEnabled: boolean;
  captionOpening: boolean;
  captionSaving: boolean;
  captionError: string;
  takingOver: boolean;
  /** 上传通道正在自动重连：录音与字幕各自独立，界面据此显示状态而不是报错。 */
  recovering: boolean;
  captionRecovering: boolean;
};

const emptyView: RecordingView = {
  status: null, captions: null, devices: null, deviceId: null, listing: false,
  capturing: false, opening: false, saving: false, error: '',
  captionsEnabled: false, captionOpening: false, captionSaving: false, captionError: '', takingOver: false,
  recovering: false, captionRecovering: false,
};
const recordingInterval = 2_000;
const captionInterval = 450;
/** 讲台端固定身份：同一浏览器（讲台电脑）刷新、重开标签沿用同一持有者，自动接续不抢麦。 */
const captureOwnerKey = 'mylubaobao.stage.capture-owner';
function stageOwnerId(): string {
  try {
    const existing = window.localStorage.getItem(captureOwnerKey);
    if (existing && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(existing)) return existing;
    const created = crypto.randomUUID();
    window.localStorage.setItem(captureOwnerKey, created);
    return created;
  } catch { return crypto.randomUUID(); }
}

function recordingBusy(state: RecordingStatus | null) {
  return !!state && !state.owned && (state.status === 'recording' || state.status === 'paused');
}

function captionsBusy(state: CaptionState | null) {
  return !!state && !state.owned && (state.status === 'starting' || state.status === 'active' || state.status === 'finishing');
}

class MeetingRecorder {
  private readonly ownerId = stageOwnerId();
  private view = { ...emptyView, deviceId: recallAudioDevice() };
  private meeting: Meeting | null = null;
  private visible = false;
  private blocked = false;
  private closingPage = false;
  private deviceRead: AbortController | null = null;
  private input: RecordingCapture | null = null;
  private recording: RecordingSink | null = null;
  private caption: CaptionSink | null = null;
  private interruptedCaptionSession: string | null = null;
  private recordingEnabled = false;
  private opening: AbortController | null = null;
  private openingTask: Promise<void> | null = null;
  private openingMode: Mode | null = null;
  private settling = false;
  private pendingInputFailure: { meetingId: string; reason: 'device' | 'processor' } | null = null;
  private readonly pendingSinkFailures = new Map<Sink, unknown>();
  private checkingRecording = false;
  private checkingCaptions = false;
  private deviceResumeTried: string | null = null;
  // 采集中断后的自动重开：设备临时用不了时不必让人手动重选，先自己接一次。
  private autoRestartTimer: number | undefined;
  private autoRestartAttempts = 0;
  private autoRestartCheck: number | undefined;
  // 录音与字幕都随「上课」自动开启：不再保存手动意图，暂停时释放麦克风，继续上课自动续起。
  private pendingResumeModes: Mode[] = [];
  // 采集器原地重建：换输出设备（投屏）或系统挂起只会毁掉音频渲染管道，sink 还活着。
  private rebuildingInput = false;
  private rebuildController: AbortController | null = null;
  // 原地重建的窗口要覆盖整段音频服务重启（投屏、换输出设备常见 3–9s）：一次不成还有下一档。
  private readonly inputRebuildDelays = [400, 1_200, 2_500, 5_000] as const;
  // 设备枚举缺项时的复检：只认采集器自己的 ended/mute 判定，枚举不参与中断决策。
  private deviceRecheck: number | undefined;
  private deviceMissing = false;
  private readonly notify: (view: RecordingView) => void;
  // 强制收回另一个窗口占着的麦克风：只有经用户确认后才会走到这里。
  private takingOver = false;
  // 本窗口曾经拿到过控制权：之后因睡眠、合盖或长时间断网丢租约，属于「自己断了」而不是「别人在录」，
  // 应当自动收回继续录；只有从未拿到过（确实是另一个窗口）才需要人工介入。
  private claimedRecording = false;
  private claimedCaptions = false;
  private reclaimAt = 0;
  private reclaimStrikes = 0;

  constructor(notify: (view: RecordingView) => void) {
    this.notify = notify;
  }

  private update(changes: Partial<RecordingView>) {
    this.view = { ...this.view, ...changes };
    this.notify(this.view);
  }

  observe(meeting: Meeting | null, visible: boolean, blocked: boolean) {
    const previous = this.meeting;
    this.meeting = meeting;
    this.visible = visible;
    this.blocked = blocked;
    if (previous?.id !== meeting?.id) {
      this.deviceRead?.abort();
      this.deviceRead = null;
      window.clearTimeout(this.deviceRecheck);
      this.deviceRecheck = undefined;
      this.deviceMissing = false;
      this.opening?.abort();
      this.abandonInput();
      this.interruptedCaptionSession = null;
      this.recordingEnabled = false;
      this.deviceResumeTried = null;
      this.pendingResumeModes = [];
      this.update({ ...emptyView, deviceId: recallAudioDevice() });
    } else if (meeting?.phase === 'paused' || meeting?.phase === 'ended') {
      // 暂停/结束由阶段 transition() 统一 flush 并 settle，避免在这里直接丢弃尾段。
      if (this.view.listing) this.deviceRead?.abort();
      this.pendingResumeModes = [];
      if (meeting?.phase === 'ended') {
        this.recordingEnabled = false;
        this.update({ capturing: false, captionsEnabled: false });
      }
    } else if (this.view.listing && !visible) {
      this.deviceRead?.abort();
    }
    // 会议处于 running 时按「缺什么补什么」自动补齐录音与字幕，不依赖手动意图或暂停边沿。
    if (meeting?.phase === 'running') this.resumeAfterPause(meeting.id);
    void this.checkRecording();
    void this.checkCaptions();
    this.resumeKnownDevice();
  }

  /**
   * 会议运行中补齐应开启的采集；录音与转写共用麦克风，需串行开启。
   * 录音与转写都是内化能力：上课中且已选麦克风即自动开启，下课/结束自动停止，继续上课自动续起。
   */
  private resumeAfterPause(meetingId: string) {
    if (!this.visible || this.closingPage || this.blocked || !this.view.deviceId) return;
    // 已在采集中或正在开启则无需重复；pendingResumeModes 非空说明上一轮编排尚未完成。
    if (this.pendingResumeModes.length || this.openingTask || this.settling) return;
    const needRecording = !this.recording;
    const needCaptions = !this.caption;
    if (!needRecording && !needCaptions) return;
    this.pendingResumeModes = [];
    if (needRecording) this.pendingResumeModes.push('recording');
    if (needCaptions) this.pendingResumeModes.push('captions');
    this.drainPendingResume(meetingId);
  }

  private drainPendingResume(meetingId: string) {
    if (this.settling || this.openingTask || this.pendingResumeModes.length === 0) return;
    if (this.meeting?.id !== meetingId || this.meeting.phase !== 'running' || this.closingPage) {
      this.pendingResumeModes = [];
      return;
    }
    const mode = this.pendingResumeModes.shift();
    if (!mode) return;
    this.start(mode, meetingId, true);
    // start() 同步早退（另一窗口占用/正在开启）时继续处理下一项，避免队列卡住。
    if (!this.openingTask && this.pendingResumeModes.length > 0) {
      queueMicrotask(() => this.drainPendingResume(meetingId));
    }
  }

  /** 会议就绪且设备列表未知时，静默枚举一次（不弹授权），以便自动恢复上次记住的麦克风。 */
  private resumeKnownDevice() {
    const meeting = this.meeting;
    if (!meeting || !this.visible || this.blocked || this.deviceResumeTried === meeting.id) return;
    if (meeting.phase !== 'draft' && meeting.phase !== 'running') return;
    if (this.view.devices !== null || this.view.listing || this.deviceRead || this.recordingEnabled || this.view.captionsEnabled) return;
    if (!recallAudioDevice()) return;
    this.deviceResumeTried = meeting.id;
    void this.readDevices(meeting.id, false);
  }

  private applyRecording(status: RecordingStatus) {
    const previous = this.view.status;
    if (this.meeting?.id !== status.meetingId || (previous && previous.serverTime > status.serverTime)) return;
    if (status.owned) this.claimedRecording = true;
    this.update({ status });
  }

  private applyCaption(status: CaptionState) {
    const previous = this.view.captions;
    if (this.meeting?.id !== status.meetingId || (previous && previous.revision > status.revision) ||
        (status.sessionId !== null && status.sessionId === this.interruptedCaptionSession)) return false;
    if (status.owned) this.claimedCaptions = true;
    if (previous?.revision !== status.revision || previous.owned !== status.owned || previous.status !== status.status) {
      this.update({ captions: status });
    }
    return true;
  }

  /**
   * 自己丢掉的租约可以自动夺回：睡眠唤醒、长断网超时都走这里。
   * 连续两次抢不回来就交回人工，避免两台仍然活着的窗口每 2 秒互相夺权。
   */
  private canReclaim() {
    if (Date.now() - this.reclaimAt > 300_000) this.reclaimStrikes = 0;
    if (this.reclaimStrikes >= 2) return false;
    this.reclaimStrikes += 1;
    this.reclaimAt = Date.now();
    return true;
  }

  private async reown(meetingId: string, mode: Mode) {
    const recording = mode === 'recording';
    const sink = recording ? this.recording : this.caption;
    if (sink) {
      this.detach(sink);
      sink.queue.close();
    }
    if (recording) this.recordingEnabled = true;
    else this.update({ captionsEnabled: true, captionError: '' });
    try {
      await recordingApi.takeover(meetingId);
      await captionApi.takeover(meetingId, this.ownerId);
      this.applyRecording(await recordingApi.status(meetingId, this.ownerId));
      this.applyCaption(await captionApi.status(meetingId, this.ownerId));
    } catch {
      // 网络还没回来：下一轮轮询继续，不把意图清掉。
      return;
    }
    this.start(mode, meetingId, true);
  }

  private interruptCaption(sink: CaptionSink, error: string) {
    if (this.meeting?.id !== sink.meetingId) return;
    this.interruptedCaptionSession = sink.sessionId;
    const captions = this.view.captions;
    this.update({ captionsEnabled: false, captionError: error,
      ...(captions?.sessionId === sink.sessionId ? {
        captions: { ...captions, status: 'error', owned: false, sessionId: null, partial: null, error },
      } : {}),
    });
  }

  private canChooseDevice(meetingId: string) {
    return this.meeting?.id === meetingId && this.meeting.phase !== 'ended' &&
      !this.closingPage && !this.blocked &&
      !this.openingTask && !this.settling && !this.view.listing && !this.recordingEnabled && !this.view.captionsEnabled &&
      !this.recording && !this.caption &&
      !recordingBusy(this.view.status) && !captionsBusy(this.view.captions);
  }

  listDevices(meetingId: string) {
    if (this.canChooseDevice(meetingId)) void this.readDevices(meetingId, true);
  }

  selectDevice(meetingId: string, deviceId: string | null) {
    if (this.canChooseDevice(meetingId) && (deviceId === null || this.view.devices?.some(device => device.id === deviceId))) {
      if (deviceId) rememberAudioDevice(deviceId);
      this.update({ deviceId, error: '', captionError: '' });
      // 上课中补选好麦克风即自动开始录音与后台转写，不需要再点任何按钮。
      if (deviceId && this.meeting?.phase === 'running') this.resumeAfterPause(meetingId);
    }
  }

  devicesChanged() {
    const meeting = this.meeting;
    if (meeting && meeting.phase !== 'ended' &&
        (this.visible || this.input) && !this.closingPage && this.view.devices !== null && !this.deviceRead) {
      void this.readDevices(meeting.id, false);
    }
  }

  private async readDevices(meetingId: string, requestPermission: boolean) {
    this.deviceRead?.abort();
    const controller = new AbortController();
    this.deviceRead = controller;
    if (requestPermission) this.update({ listing: true, error: '' });
    try {
      if (requestPermission) {
        const [recording, captions] = await Promise.all([
          recordingApi.status(meetingId, this.ownerId), captionApi.status(meetingId, this.ownerId),
        ]);
        controller.signal.throwIfAborted();
        this.applyRecording(recording);
        this.applyCaption(captions);
        if (recording.phase === 'ended') throw new Error('课程已结束，不能选择麦克风。');
        if (recordingBusy(recording) || captionsBusy(captions)) throw new Error('另一个窗口正在使用本场麦克风。');
      }
      const devices = await listRecordingDevices(controller.signal, requestPermission);
      if (controller.signal.aborted || this.meeting?.id !== meetingId) return;
      const selected = this.view.deviceId;
      const hasSelected = selected !== null && devices.some(device => device.id === selected);
      // 未显式选择时，自动恢复上次记住的麦克风，避免每次开会都要重新配置。
      const remembered = recallAudioDevice();
      const restored = !hasSelected && selected === null && remembered && devices.some(device => device.id === remembered)
        ? remembered : selected;
      // Chrome 重建音频服务（换输出设备、投屏、睡眠唤醒）后会轮换 deviceId。
      // 同一个麦克风换了编号不等于设备丢失：先按设备名迁移，再谈不可用。
      const known = restored === null ? '' : (this.view.devices?.find(device => device.id === restored)?.label ?? '');
      const migrated = !hasSelected && known ? devices.find(device => device.label === known) : undefined;
      const effective = migrated?.id ?? restored;
      const present = effective !== null && devices.some(device => device.id === effective);
      // 枚举里暂时缺项也不清 deviceId——清掉之后自动重连就无从做起，
      // 这正是过去「断了必须手动重选、手动刷新」的直接原因。
      this.update({ devices, deviceId: effective });
      if (migrated) rememberAudioDevice(migrated.id);
      // 采集器还在跑就说明麦克风没拔：设备是否真的断开由采集器的 ended/mute/挂起判定，
      // 枚举结果不参与中断决策，避免投屏、切网这类瞬时抖动把整场录音打断。
      const wasMissing = this.deviceMissing;
      this.deviceMissing = !present;
      if (this.deviceMissing && !wasMissing) this.scheduleDeviceRecheck(meetingId);
    } catch (error) {
      if (!controller.signal.aborted && this.meeting?.id === meetingId && requestPermission) {
        this.update({ error: meetingErrorText(error, recordingCaptureError(error)) });
      }
    } finally {
      if (this.deviceRead === controller) {
        this.deviceRead = null;
        if (requestPermission) this.update({ listing: false });
        // 设备枚举补齐（或恢复记住的设备）后，若已在上课且已选麦克风，自动补起录音与后台转写。
        if (this.meeting?.id === meetingId && this.meeting.phase === 'running' && this.view.deviceId) {
          this.resumeAfterPause(meetingId);
        }
      }
    }
  }

  /**
   * 枚举里短暂缺设备时复检一次：音频服务重建后新 id 才可用，立刻判定会误杀。
   * 每段「缺失」只复检一次，避免枚举与复检互相触发。
   */
  private scheduleDeviceRecheck(meetingId: string) {
    if (this.deviceRecheck !== undefined) return;
    this.deviceRecheck = window.setTimeout(() => {
      this.deviceRecheck = undefined;
      if (this.closingPage || this.meeting?.id !== meetingId || this.view.listing || this.deviceRead) return;
      void this.readDevices(meetingId, false);
    }, 1_500);
  }

  /** 采集器的回调只组装一次：首次开启与中途重建共用，避免两套行为分叉。 */
  private createCapture(controller: AbortController, deviceId: string, pending?: { reason?: 'device' | 'processor' }) {
    return openRecordingCapture(controller.signal, deviceId, (frame, startedAt, gapMs) => {
      this.handleFrame(frame.bytes, startedAt + frame.offset * 1000 / recordingLimits.sampleRate, gapMs);
    }, reason => {
      if (this.input) void this.recoverInput(reason);
      else if (pending) pending.reason ??= reason;
      else void this.inputInterrupted(reason);
    }, true);
  }

  /**
   * 采集中断先救场再谈断线：换输出设备、投屏、系统挂起只会毁掉音频渲染管道，
   * 录音与字幕的 session 本身是好的，重建采集器就能接着录，只留一个缺口。
   * 真正的拔麦（track ended）重开也拿不到流，几次之后仍会落到 inputInterrupted。
   */
  private async recoverInput(reason: 'device' | 'processor') {
    const meeting = this.meeting;
    const hasSinks = !!this.recording || !!this.caption;
    if (!meeting || !hasSinks || !this.view.deviceId || this.closingPage || this.settling || this.rebuildingInput) {
      if (!this.rebuildingInput) await this.inputInterrupted(reason);
      return;
    }
    this.rebuildingInput = true;
    try {
      for (let attempt = 0; attempt < this.inputRebuildDelays.length; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => window.setTimeout(resolve, this.inputRebuildDelays[attempt - 1]));
        if (this.closingPage || this.meeting?.id !== meeting.id || this.meeting.phase !== 'running') return;
        if (!this.recording && !this.caption) return;
        if (await this.reopenCapture(meeting.id)) {
          this.update({ error: '', captionError: '' });
          return;
        }
      }
    } finally {
      this.rebuildingInput = false;
    }
    if (!this.closingPage && (this.recording || this.caption)) await this.inputInterrupted(reason);
  }

  private async reopenCapture(meetingId: string): Promise<boolean> {
    const deviceId = this.view.deviceId;
    if (!deviceId) return false;
    const stale = this.input;
    this.input = null;
    await stale?.close(false).catch(() => {});
    const controller = new AbortController();
    this.rebuildController = controller;
    try {
      const capture = await this.createCapture(controller, deviceId);
      if (controller.signal.aborted || this.closingPage || this.meeting?.id !== meetingId ||
          (!this.recording && !this.caption)) {
        await capture.close(false).catch(() => {});
        return false;
      }
      this.input = capture;
      return true;
    } catch {
      return false;
    } finally {
      if (this.rebuildController === controller) this.rebuildController = null;
    }
  }

  /** 开始会议后由 observe/checkRecording 自动补起录音与字幕（共用麦克风串行开启）。 */
  start(mode: Mode, meetingId: string, restore = false) {
    const captions = mode === 'captions';
    const fail = (message: string) => this.update(captions
      ? { captionsEnabled: false, captionError: message }
      : { capturing: false, error: message });
    const deviceId = this.view.deviceId;
    // 前置条件不满足时给出明确原因。此前这些分支直接 return，用户点「开始字幕」没有任何反馈，
    // 容易被误判为字幕功能失效；自动恢复（restore）保持静默，避免轮询期间反复弹提示。
    if (this.meeting?.id !== meetingId || this.meeting.phase !== 'running') {
      if (!restore) fail('请先开始本场会议，再开启' + (captions ? '实时字幕' : '录音') + '。');
      return;
    }
    if (this.blocked) {
      if (!restore) fail('当前页面无权限使用麦克风，请回到工作台重试。');
      return;
    }
    if (!deviceId) {
      if (!restore) fail('请先在「麦克风」中选择并授权设备，再开启' + (captions ? '字幕' : '录音') + '。');
      return;
    }
    if (this.view.listing) {
      if (!restore) fail('正在读取麦克风，请稍候再试。');
      return;
    }
    if (recordingBusy(this.view.status) || captionsBusy(this.view.captions)) {
      if (!restore) fail('另一个窗口正在使用本场麦克风，请先在那里结束。');
      return;
    }
    if (this.openingTask || this.settling || this.closingPage ||
        (captions ? this.caption !== null : this.recording !== null)) return;
    const controller = new AbortController();
    this.opening = controller;
    this.openingMode = mode;
    this.update(mode === 'recording' ? { opening: true, error: '' } : { captionOpening: true, captionError: '' });
    const task = this.open(mode, meetingId, deviceId, controller, restore);
    this.openingTask = task;
    void task.finally(() => {
      this.opening = null;
      this.openingTask = null;
      this.openingMode = null;
      this.update(mode === 'recording' ? { opening: false } : { captionOpening: false });
      this.drainPendingResume(meetingId);
    });
  }

  /**
   * 收回被另一个窗口占着的麦克风（崩溃、断网、合盖后旧租约会挂满 60s）。
   * 两条通道一并释放——失联的往往是同一台设备同一个窗口——然后按用户意图立刻开对应通道。
   */
  async takeover(meetingId: string, mode: Mode) {
    if (this.meeting?.id !== meetingId || this.meeting.phase !== 'running' || this.takingOver) return;
    const captions = mode === 'captions';
    this.takingOver = true;
    this.update({ takingOver: true, ...(captions ? { captionError: '' } : { error: '' }) });
    try {
      await recordingApi.takeover(meetingId);
      await captionApi.takeover(meetingId, this.ownerId);
      // 收回后按服务端真实状态刷新，界面上「另一个窗口正在录音」的提示随之消失。
      this.applyRecording(await recordingApi.status(meetingId, this.ownerId));
      this.applyCaption(await captionApi.status(meetingId, this.ownerId));
    } catch (error) {
      const message = meetingErrorText(error, '收回麦克风失败，请稍后重试。');
      this.update(captions ? { captionError: message } : { error: message });
      return;
    } finally {
      this.takingOver = false;
      this.update({ takingOver: false });
    }
    this.start(mode, meetingId);
  }

  private async open(mode: Mode, meetingId: string, deviceId: string, controller: AbortController, restore: boolean) {
    let sink: Sink | undefined;
    try {
      sink = mode === 'recording' ? await this.openRecording(meetingId) : await this.openCaption(meetingId, controller.signal);
      controller.signal.throwIfAborted();
      if (sink.mode === 'recording') this.recording = sink;
      else this.caption = sink;

      if (!this.input) {
        const pending: { reason?: 'device' | 'processor' } = {};
        const capture = await this.createCapture(controller, deviceId, pending);
        if (controller.signal.aborted || this.meeting?.id !== meetingId) {
          await capture.close(false);
          controller.signal.throwIfAborted();
          throw new Error('会议已切换。');
        }
        this.input = capture;
        // 只认采集器自己报的中断：设备 id 因音频服务重建而轮换时，流的来源并没有变。
        if (pending.reason) void this.inputInterrupted(pending.reason);
      }
      if (controller.signal.aborted || !this.input || (mode === 'recording' ? this.recording !== sink : this.caption !== sink)) return;
      if (mode === 'recording') this.recordingEnabled = true;
      this.update(mode === 'recording' ? { capturing: true } : { captionsEnabled: true });
    } catch (error) {
      const meetingUnchanged = this.meeting?.id === meetingId;
      if (sink) {
        this.detach(sink);
        // A remote pause keeps its existing recording ownership for the next resume.
        if (!(sink.mode === 'recording' && restore && this.meeting?.phase === 'paused' && meetingUnchanged)) {
          await this.release(sink, controller.signal.aborted ? 'manual' : 'interrupted').catch(() => {});
        }
      } else if (mode === 'captions' && controller.signal.aborted) {
        const state = await captionApi.status(meetingId, this.ownerId).catch(() => null);
        if (state?.owned && state.sessionId) {
          await captionApi.stop(meetingId, this.ownerId, state.sessionId, false)
            .then(value => this.applyCaption(value), () => {});
        }
      }
      if (!this.recording && !this.caption) await this.closeInput(false).catch(() => {});
      if (!controller.signal.aborted && meetingUnchanged) {
        const denied = error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
        if (denied) {
          this.update({ devices: null, deviceId: null });
        } else if (error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')) {
          // 设备换号或暂时不可用：保留 deviceId，交给重新枚举按设备名迁移。
          // 曾经在这里清空 deviceId，结果是自动重连自己把依据删掉，必须人工重选麦克风。
          this.scheduleDeviceRecheck(meetingId);
        }
        const message = meetingErrorText(error, recordingCaptureError(error));
        if (mode === 'recording') {
          this.update({ capturing: false, error: message });
        } else this.update({ captionsEnabled: false, captionError: message });
        // 只有权限类失败才交回人工。其余（设备暂时不可用、音频服务重建、字幕服务未就绪）
        // 保持重连意图并按退避继续排期——一次失败就永久停止，正是「断了不回来」的原因。
        if (!denied && this.meeting?.phase === 'running') {
          this.scheduleAutoRestart(mode === 'recording', mode === 'captions', 'processor', meetingId);
        } else if (mode === 'recording') {
          this.recordingEnabled = false;
        }
      }
    }
  }

  private async openRecording(meetingId: string): Promise<RecordingSink> {
    const status = await recordingApi.start(meetingId, this.ownerId);
    this.applyRecording(status);
    const { generation } = status;
    if (!status.owned || generation === null || status.status !== 'recording') {
      throw new Error('当前会议的录音窗口不可用。');
    }
    const queue = new UploadQueue(status.nextSequence, 6, async (frame, signal) => {
      const initialGapMs = frame.sequence === status.nextSequence ? sink.initialGapMs ?? 0 : 0;
      this.applyRecording(await recordingApi.append(
        meetingId, this.ownerId, generation, frame.sequence, frame.startedAt, frame.bytes, signal, initialGapMs,
      ));
    }, error => void this.sinkInterrupted(sink, error), 7_000,
      // 上传重连期间界面给出持续状态，而不是整条录音停下。
      recovering => this.update({ recovering }));
    const sink: RecordingSink = {
      mode: 'recording', meetingId, generation, clockOffset: status.serverTime - Date.now(), queue, initialGapMs: null,
      batch: new RecordingBatch((bytes, startedAt) => queue.push(bytes, startedAt)),
    };
    return sink;
  }

  private async openCaption(meetingId: string, signal: AbortSignal): Promise<CaptionSink> {
    let status = await captionApi.start(meetingId, this.ownerId, signal);
    signal.throwIfAborted();
    if (status.sessionId && status.sessionId === this.interruptedCaptionSession) {
      // A failed stop can leave the old server session alive with a nonzero frame sequence.
      try {
        await captionApi.stop(meetingId, this.ownerId, status.sessionId, true);
      } catch (error) {
        if (!(error instanceof MeetingRequestError && error.code === 'CAPTION_SESSION')) throw error;
      }
      signal.throwIfAborted();
      status = await captionApi.start(meetingId, this.ownerId, signal);
    }
    signal.throwIfAborted();
    this.applyCaption(status);
    const { sessionId } = status;
    const accepted = this.view.captions;
    if (sessionId === null || sessionId === this.interruptedCaptionSession ||
        accepted?.sessionId !== sessionId || !accepted.owned || accepted.status !== 'active') {
      throw new Error(accepted?.error ?? status.error ?? '当前会议的字幕窗口不可用。');
    }
    const queue = new UploadQueue(0, 120, async (frame, signal) => {
      const next = await captionApi.append(
        meetingId, this.ownerId, sessionId, frame.sequence, frame.startedAt, frame.bytes, signal, frame.discontinuity,
      );
      if (!signal.aborted) this.applyCaption(next);
    }, error => void this.sinkInterrupted(sink, error), 20_000,
      recovering => this.update({ captionRecovering: recovering }),
      { concurrency: 4, adaptiveBatch: true, frameBytes: captionLimits.maxFrameBytes });
    const sink: CaptionSink = {
      mode: 'captions', meetingId, sessionId, clockOffset: status.serverTime - Date.now(), queue,
      readyAt: status.serverTime, nextStartedAt: null,
    };
    return sink;
  }

  private handleFrame(bytes: ArrayBuffer, startedAt: number, gapMs: number) {
    if (this.recording) {
      this.recording.initialGapMs ??= Math.round(gapMs);
      this.recording.batch.push(bytes, startedAt + this.recording.clockOffset);
    }
    const caption = this.caption;
    if (!caption) return;
    const at = Math.round(startedAt + caption.clockOffset);
    const expected = caption.nextStartedAt ?? at;
    const discontinuity = caption.nextStartedAt === null
      ? Math.min(gapMs, at - caption.readyAt) > captionLimits.continuityToleranceMs
      : at - expected > captionLimits.continuityToleranceMs;
    caption.queue.push(bytes, at, discontinuity);
    caption.nextStartedAt = (discontinuity ? at : expected)
      + bytes.byteLength * 1000 / (captionLimits.sampleRate * recordingLimits.bytesPerSample);
  }

  private closeInput(flush: boolean) {
    const capture = this.input;
    this.input = null;
    return capture?.close(flush) ?? Promise.resolve();
  }

  private detach(sink: Sink) {
    if (sink === this.recording) {
      this.recording = null;
      this.update({ capturing: false });
    } else if (sink === this.caption) this.caption = null;
  }

  private abandonInput() {
    this.pendingInputFailure = null;
    this.pendingSinkFailures.clear();
    for (const sink of [this.recording, this.caption]) {
      if (!sink) continue;
      this.detach(sink);
      sink.queue.close();
    }
    void this.closeInput(false).catch(() => {});
  }

  private async release(sink: Sink, reason: 'manual' | 'transition' | 'interrupted') {
    if (sink.mode === 'recording') {
      this.applyRecording(await recordingApi.stop(sink.meetingId, this.ownerId, sink.generation, reason));
    } else {
      this.applyCaption(await captionApi.stop(sink.meetingId, this.ownerId, sink.sessionId, reason === 'interrupted'));
    }
  }

  private async settleSinks(modes: Mode[], reason: 'manual' | 'transition' | 'interrupted') {
    const recording = modes.includes('recording') ? this.recording : null;
    const caption = modes.includes('captions') ? this.caption : null;
    const keepInput = (!!this.recording && !recording) || (!!this.caption && !caption);
    const capture = this.input;
    let failedInput = capture?.isInputStalled() ?? false;
    try {
      if (keepInput) await capture?.flush();
      else await this.closeInput(true);
      failedInput ||= capture?.isInputStalled() ?? false;
    } catch {
      failedInput = true;
    }
    const sinks = [recording, caption].filter((sink): sink is Sink => sink !== null);
    for (const sink of sinks) {
      this.detach(sink);
      if (sink.mode === 'recording') sink.batch.flush();
    }
    await Promise.all(sinks.map(async sink => {
      let damaged = failedInput;
      try { await sink.queue.settle(); } catch { damaged = true; }
      sink.queue.close();
      try { await this.release(sink, damaged ? 'interrupted' : reason); } catch { damaged = true; }
      if (damaged && this.meeting?.id === sink.meetingId) {
        if (sink.mode === 'recording') {
          this.recordingEnabled = false;
          this.update({ error: '部分录音尾段未得到保存确认。' });
        } else {
          this.interruptCaption(sink, '部分字幕尾段未得到保存确认。');
        }
      }
    }));
  }

  async stop(mode: Mode, meetingId: string) {
    if (this.meeting?.id !== meetingId || this.settling) return;
    this.settling = true;
    // 用户主动停止：把排期中的自动重连一起取消，否则停止会被重连悄悄撤销。
    this.cancelAutoRestart();
    if (mode === 'recording') this.recordingEnabled = false;
    this.update(mode === 'recording' ? { saving: true, error: '' } : { captionSaving: true, captionsEnabled: false, captionError: '' });
    try {
      if (this.openingMode === mode) {
        this.opening?.abort();
        await this.openingTask;
      }
      if (mode === 'recording' && !this.recording && this.view.status?.owned && this.view.status.generation !== null) {
        const status = await recordingApi.stop(meetingId, this.ownerId, this.view.status.generation, 'manual');
        this.applyRecording(status);
      } else {
        await this.settleSinks([mode], 'manual');
      }
    } catch (error) {
      this.update(mode === 'recording'
        ? { error: meetingErrorText(error, '录音停止状态尚未得到确认。') }
        : { captionError: meetingErrorText(error, '字幕停止状态尚未得到确认。') });
    } finally {
      this.update(mode === 'recording' ? { saving: false } : { captionSaving: false });
      this.endSettlement();
    }
  }

  async transition(meetingId: string, commit: () => Promise<MeetingSnapshot | null>) {
    if (this.settling) return null;
    if (!this.input && !this.openingTask && !this.recording && !this.caption && !this.recordingEnabled &&
        !this.view.captionsEnabled) return commit();
    this.settling = true;
    this.pendingResumeModes = [];
    // 换阶段时由自动编排统一重启，自动重连不再叠加排期。
    this.cancelAutoRestart();
    this.update({ saving: this.recordingEnabled || this.openingMode === 'recording',
      captionSaving: this.view.captionsEnabled || this.openingMode === 'captions' });
    try {
      this.opening?.abort();
      await this.openingTask;
      if (this.meeting?.id !== meetingId) return null;
      await this.settleSinks(['recording', 'captions'], 'transition');
      const result = await commit();
      // 下课/结束/换场后释放采音标记：暂停时允许重选麦克风，继续上课由 running 自动续起。
      this.recordingEnabled = false;
      // 阶段切换由服务端记录缺段（课间/未确认尾段），旧阶段的异常提示不带到课间或结束态。
      this.update({ captionsEnabled: false, error: '', captionError: '' });
      if (result?.id === meetingId) this.meeting = result;
      return result;
    } finally {
      this.update({ saving: false, captionSaving: false });
      this.endSettlement();
      void this.checkRecording();
      void this.checkCaptions();
    }
  }

  private async inputInterrupted(reason: 'device' | 'processor') {
    if (!this.meeting) return;
    const meetingId = this.meeting.id;
    if (this.settling) {
      this.pendingInputFailure ??= { meetingId, reason };
      return;
    }
    const hadRecording = this.recordingEnabled || !!this.recording;
    const hadCaptions = this.view.captionsEnabled || !!this.caption;
    const device = reason === 'device';
    // 投屏、切换输出设备只毁掉采样管线，麦克风和字幕会话本身都还在：
    // 字幕不跟着录音一起结算，省掉重开识别器，时间轴也能接着走。
    const keepCaptions = reason === 'processor' && !!this.caption && hadCaptions;
    this.recordingEnabled = false;
    this.settling = true;
    // 断开时保留已选设备：设备切换、蓝牙重连、系统挂起之后同一麦克风常常还能用，
    // 清掉 deviceId 会逼用户重新选一遍，自动重连也就无从做起。
    this.update({
      saving: hadRecording,
      captionSaving: keepCaptions ? false : hadCaptions,
      ...(keepCaptions ? {} : { captionsEnabled: false }),
    });
    try {
      const paused = !this.recording && this.view.status?.owned && this.view.status.generation !== null ? this.view.status : null;
      await this.settleSinks(keepCaptions ? ['recording'] : ['recording', 'captions'], 'interrupted');
      if (paused?.generation != null) {
        await recordingApi.stop(meetingId, this.ownerId, paused.generation, 'interrupted').then(status => this.applyRecording(status), () => {});
      }
      if (this.meeting?.id === meetingId) {
        const message = device ? '麦克风暂时断开，正在自动重连；仍不行请重新选择麦克风。' : '音频采样已中断，正在自动重连。';
        this.update({ error: hadRecording || !hadCaptions ? [message, this.view.error].filter(Boolean).join(' ') : '',
          captionError: hadCaptions && !keepCaptions ? [message, this.view.captionError].filter(Boolean).join(' ') : '' });
      }
    } finally {
      this.update({ saving: false, captionSaving: false });
      this.endSettlement();
      if (device) this.devicesChanged();
      this.scheduleAutoRestart(hadRecording, keepCaptions ? false : hadCaptions, reason, meetingId);
    }
  }

  /**
   * 中断后一直重连，直到设备回来或会议暂停/结束——演示期间不该因为一次设备抖动就交回人工。
   * 退避从 400ms 逐步到 30s，恢复后次数归零。
   */
  private scheduleAutoRestart(recording: boolean, captions: boolean, reason: 'device' | 'processor', meetingId: string) {
    if (!recording && !captions) return;
    if (this.autoRestartTimer !== undefined || this.closingPage) return;
    if (this.meeting?.id !== meetingId || this.meeting.phase !== 'running') return;
    if (!this.view.deviceId || this.view.listing) return;
    const base = reason === 'device' ? 700 : 400;
    const delay = Math.min(30_000, base * 2 ** Math.min(this.autoRestartAttempts, 5));
    this.autoRestartAttempts += 1;
    this.autoRestartTimer = window.setTimeout(() => {
      this.autoRestartTimer = undefined;
      if (this.closingPage || this.meeting?.id !== meetingId || this.meeting.phase !== 'running') return;
      this.recordingEnabled = recording || this.recordingEnabled;
      if (recording && !this.recording) this.start('recording', meetingId, true);
      if (captions && !this.caption) this.start('captions', meetingId, true);
      window.clearTimeout(this.autoRestartCheck);
      this.autoRestartCheck = window.setTimeout(() => {
        this.autoRestartCheck = undefined;
        const restored = (!recording || !!this.recording) && (!captions || !!this.caption);
        if (restored) {
          this.autoRestartAttempts = 0;
          this.update({ error: '', captionError: '' });
        }
        // 没接回来就保持重连意图，下一轮由 inputInterrupted 继续排期；
        // 清掉意图会让「麦克风暂时断开」变成永久停止，与保活要求相反。
      }, reason === 'device' ? 4_000 : 3_000);
    }, delay);
  }

  /** 用户主动停止或会议换阶段时，取消排期中的自动重连。 */
  private cancelAutoRestart() {
    window.clearTimeout(this.autoRestartTimer);
    window.clearTimeout(this.autoRestartCheck);
    this.autoRestartTimer = undefined;
    this.autoRestartCheck = undefined;
    this.autoRestartAttempts = 0;
  }

  private endSettlement() {
    this.settling = false;
    const pending = this.pendingInputFailure;
    this.pendingInputFailure = null;
    const sinkFailures = [...this.pendingSinkFailures];
    this.pendingSinkFailures.clear();
    if (pending && pending.meetingId === this.meeting?.id &&
        (this.input || this.recordingEnabled || this.view.captionsEnabled)) {
      void this.inputInterrupted(pending.reason);
    } else {
      for (const [sink, error] of sinkFailures) void this.sinkInterrupted(sink, error);
    }
  }

  private async sinkInterrupted(sink: Sink, error: unknown) {
    if (sink !== this.recording && sink !== this.caption) return;
    if (this.settling) {
      this.pendingSinkFailures.set(sink, error);
      return;
    }
    if (this.meeting?.phase !== 'running') return;
    // 分片被以「已不是 owner / 会话已失效」拒绝：就是自己丢了租约（睡眠、长断网），
    // 自动收回比停下来等人重开更符合保活要求。
    if (error instanceof MeetingRequestError &&
        (error.code === 'RECORDING_OWNER' || error.code === 'CAPTION_SESSION') &&
        (sink.mode === 'recording' ? this.claimedRecording : this.claimedCaptions) && this.canReclaim()) {
      await this.reown(this.meeting!.id, sink.mode === 'recording' ? 'recording' : 'captions');
      return;
    }
    if (error instanceof MeetingRequestError) {
      const actual = await meetingApi.current().catch(() => null);
      if (sink !== this.recording && sink !== this.caption) return;
      if (this.settling) {
        this.pendingSinkFailures.set(sink, error);
        return;
      }
      if (actual && (actual.id !== sink.meetingId || actual.phase !== 'running')) {
        this.abandonInput();
        if (actual.id === sink.meetingId) this.meeting = actual;
        if (actual.id !== sink.meetingId || actual.phase !== 'paused') {
          this.recordingEnabled = false;
          this.update({ captionsEnabled: false });
        }
        return;
      }
      if (actual && (error.code === 'RECORDING_PHASE' || error.code === 'CAPTION_PHASE')) {
        this.detach(sink);
        sink.queue.close();
        if (!this.recording && !this.caption) await this.closeInput(false).catch(() => {});
        return;
      }
    }
    this.settling = true;
    this.detach(sink);
    sink.queue.close();
    if (sink.mode === 'recording') {
      this.recordingEnabled = false;
      this.update({ saving: true, error: meetingErrorText(error, '录音上传失败，已保存的录音仍会保留。') });
    } else {
      this.update({ captionSaving: true });
      this.interruptCaption(sink, meetingErrorText(error, '字幕流已中断，已定稿文字仍会保留。'));
    }
    try {
      if (!this.recording && !this.caption) await this.closeInput(false).catch(() => {});
      await this.release(sink, 'interrupted').catch(() => {});
    } finally {
      this.update(sink.mode === 'recording' ? { saving: false } : { captionSaving: false });
      this.endSettlement();
    }
  }

  async checkRecording() {
    const meeting = this.meeting;
    if (!meeting || this.checkingRecording || this.settling || this.closingPage ||
        (!this.visible && !this.recording && !this.recordingEnabled) || meeting.phase === 'draft') return;
    this.checkingRecording = true;
    const sink = this.recording;
    const generation = sink?.generation ?? (this.recordingEnabled && this.view.status?.owned ? this.view.status.generation : null);
    try {
      const status = generation != null ? await recordingApi.heartbeat(meeting.id, this.ownerId, generation)
        : await recordingApi.status(meeting.id, this.ownerId);
      if (this.meeting?.id !== meeting.id || this.settling || this.recording !== sink) return;
      this.applyRecording(status);
      if (this.recordingEnabled && !status.owned) {
        // 自己曾经在录（睡眠、合盖、长断网导致租约过期）：自动收回续上，不判死。
        if (this.claimedRecording && meeting.phase === 'running' && this.canReclaim()) {
          await this.reown(meeting.id, 'recording');
          return;
        }
        this.recordingEnabled = false;
        if (sink) await this.sinkInterrupted(sink, new Error('录音窗口的控制权已失效，正在自动重试。'));
      }
      // 上课中且已选麦克风：缺录音/字幕就自动补起（下课/结束阶段不会触发）。
      if (!sink && !this.openingTask && this.pendingResumeModes.length === 0 &&
          meeting.phase === 'running' && this.visible && !this.blocked &&
          !this.view.listing && this.view.deviceId &&
          !recordingBusy(status) && !captionsBusy(this.view.captions)) {
        this.resumeAfterPause(meeting.id);
      }
    } catch (error) {
      // 只有服务端明确拒绝（权限、阶段不对）才停；网络失败交给上传队列继续重连，
      // 控制权是否还在由下一次成功的状态查询判定——否则断网 60s 就足以把整场录音停掉。
      if (sink && error instanceof MeetingRequestError && error.status < 500) {
        await this.sinkInterrupted(sink, error);
      } else if (!sink && this.recordingEnabled && error instanceof MeetingRequestError && error.status < 500) {
        this.recordingEnabled = false;
        this.update({ error: '录音窗口的控制权已失效，正在自动重试。' });
      }
    } finally {
      this.checkingRecording = false;
    }
  }

  async checkCaptions() {
    const meeting = this.meeting;
    if (!meeting || this.checkingCaptions || this.settling || this.closingPage ||
        (!this.visible && !this.caption && !this.view.captionsEnabled) || meeting.phase === 'draft') return;
    this.checkingCaptions = true;
    const sink = this.caption;
    try {
      const status = await captionApi.status(meeting.id, this.ownerId);
      if (this.meeting?.id !== meeting.id || this.settling) return;
      if (!this.applyCaption(status)) return;
      if (sink && this.caption === sink && this.meeting.phase === 'running' &&
          (status.status === 'error' || !status.owned || status.sessionId !== sink.sessionId)) {
        // 自己曾开着的字幕（睡醒或断网后会话过期）：自动收回重开，不判死。
        if (this.claimedCaptions && this.canReclaim()) {
          await this.reown(meeting.id, 'captions');
          return;
        }
        await this.sinkInterrupted(sink, new MeetingRequestError(status.error ?? '字幕已中断。', 503, 'CAPTION_FAILED'));
      }
      // 会议恢复时由 resumeAfterPause 统一编排重启，避免此处抢先启动字幕。
      if (this.pendingResumeModes.length > 0) return;
      if (this.caption || this.openingTask) return;
      const wanted = this.meeting.phase === 'running' && this.visible && !this.blocked &&
        !this.closingPage && !this.view.listing && !!this.view.deviceId;
      if (!wanted) return;
      // 上课中且已选麦克风：自动开启 / 恢复后台转写，不要求用户再点「开启字幕」。
      if (captionsBusy(status) || recordingBusy(this.view.status)) {
        const message = '另一个窗口正在使用本场麦克风，实时转写暂不可用。';
        if (this.view.captionError !== message) this.update({ captionsEnabled: false, captionError: message });
      } else if (status.status === 'idle' || status.status === 'stopped' || status.status === 'error' || !status.owned) {
        // 录音与转写共用麦克风：统一交给串行编排，避免各自并发打开采音循环。
        this.resumeAfterPause(meeting.id);
      }
    } catch {
      // A transient preview read does not stop the microphone or clear the last confirmed caption.
    } finally {
      this.checkingCaptions = false;
    }
  }

  closePage() {
    this.closingPage = true;
    this.deviceRead?.abort();
    this.opening?.abort();
    this.rebuildController?.abort();
    window.clearTimeout(this.deviceRecheck);
    this.deviceRecheck = undefined;
    const sinks = [this.recording, this.caption];
    const paused = this.view.status;
    this.abandonInput();
    this.recordingEnabled = false;
    this.update({ captionsEnabled: false });
    for (const sink of sinks) if (sink) void this.release(sink, 'interrupted').catch(() => {});
    if (!sinks[0] && paused?.status === 'paused' && paused.owned && paused.generation !== null) {
      void recordingApi.stop(paused.meetingId, this.ownerId, paused.generation, 'interrupted').catch(() => {});
    }
  }

  showPage() {
    this.closingPage = false;
    // 页面从后台/缓存恢复后，若本场仍在上课且已选麦克风，自动续上后台转写。
    const meeting = this.meeting;
    if (meeting?.phase === 'running') this.resumeAfterPause(meeting.id);
  }
}

export function useMeetingRecording(meeting: Meeting | null, visible: boolean, blocked: boolean) {
  const [view, setView] = useState(emptyView);
  const [recorder] = useState(() => new MeetingRecorder(setView));
  const meetingId = meeting?.id;
  const phase = meeting?.phase;
  useEffect(() => {
    recorder.showPage();
    const recordTimer = window.setInterval(() => void recorder.checkRecording(), recordingInterval);
    const captionTimer = window.setInterval(() => void recorder.checkCaptions(), captionInterval);
    const pageHide = () => recorder.closePage();
    const pageShow = () => recorder.showPage();
    // 切回页面立刻续一次心跳与字幕状态：后台节流会把 2s 定时器拖到一分钟，
    // 回到前台第一件事是把控制权确认回来，不等下一个定时点。
    const wake = () => {
      void recorder.checkRecording();
      void recorder.checkCaptions();
    };
    const visibility = () => { if (document.visibilityState === 'visible') wake(); };
    const deviceChange = () => recorder.devicesChanged();
    const media = navigator.mediaDevices;
    media?.addEventListener('devicechange', deviceChange);
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.clearInterval(recordTimer);
      window.clearInterval(captionTimer);
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', visibility);
      media?.removeEventListener('devicechange', deviceChange);
      recorder.closePage();
    };
  }, [recorder]);
  useEffect(() => {
    recorder.observe(meetingId && phase ? { id: meetingId, phase } : null, visible, blocked);
  }, [recorder, meetingId, phase, visible, blocked]);
  const recordingState = view.status?.meetingId === meetingId && (visible || view.status?.owned) ? view.status?.status : null;
  const captionState = view.captions?.meetingId === meetingId && (visible || view.captions?.owned) ? view.captions?.status : null;
  return {
    ...view,
    audioBusy: view.opening || view.capturing || view.captionOpening ||
      recordingState === 'recording' || recordingState === 'paused' ||
      captionState === 'starting' || captionState === 'active' || captionState === 'finishing',
    listDevices: (id: string) => recorder.listDevices(id),
    selectDevice: (id: string, deviceId: string | null) => recorder.selectDevice(id, deviceId),
    start: (id: string) => recorder.start('recording', id),
    takeover: (id: string, mode: 'recording' | 'captions') => recorder.takeover(id, mode),
    stop: (id: string) => recorder.stop('recording', id),
    startCaptions: (id: string) => recorder.start('captions', id),
    stopCaptions: (id: string) => recorder.stop('captions', id),
    transition: (id: string, commit: () => Promise<MeetingSnapshot | null>) => recorder.transition(id, commit),
  };
}

export type MeetingRecording = ReturnType<typeof useMeetingRecording>;

