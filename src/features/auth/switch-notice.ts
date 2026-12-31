/**
 * 切换身份回首页时的「上次身份高亮 + 顶部提示」：经 sessionStorage 在 reload 后恢复一次。
 * 不改登录 / 退出流程，只在退出前留一条记录，首页读取后立即删除。
 */
const keys = {
  identity: 'mylubaobao:switch-identity',
  notice: 'mylubaobao:switch-notice',
};

export type SwitchIdentity = 'staff' | 'speaker' | 'student';

export function rememberSwitch(identity: SwitchIdentity, notice: string) {
  try {
    window.sessionStorage.setItem(keys.identity, identity);
    window.sessionStorage.setItem(keys.notice, notice);
  } catch { /* 隐私模式忽略 */ }
}

export function consumeSwitch(): { identity: SwitchIdentity | null; notice: string } {
  try {
    const identity = window.sessionStorage.getItem(keys.identity) as SwitchIdentity | null;
    const notice = window.sessionStorage.getItem(keys.notice) ?? '';
    window.sessionStorage.removeItem(keys.identity);
    window.sessionStorage.removeItem(keys.notice);
    return { identity, notice };
  } catch {
    return { identity: null, notice: '' };
  }
}
