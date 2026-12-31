/**
 * 讲台端麦克风记忆：只在本设备（浏览器）记住上次选择的麦克风。
 * 控台不选麦、不占用麦克风；跨窗口设备广播已移除，避免同浏览器多标签互相抢设备。
 */
const lastDeviceKey = 'meeting-last-audio-device';

export function rememberAudioDevice(deviceId: string) {
  try { window.localStorage.setItem(lastDeviceKey, deviceId); } catch { /* storage may be unavailable */ }
}

export function recallAudioDevice(): string | null {
  try { return window.localStorage.getItem(lastDeviceKey); } catch { return null; }
}
