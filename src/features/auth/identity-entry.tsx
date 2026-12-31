import { Icon } from '../../components/ui/icon.tsx';
import './admin-login.css';

export type EntryIdentity = 'staff' | 'speaker';

const options: Array<{
  id: EntryIdentity; icon: 'settings' | 'screen'; title: string; sub: string; detail: string; action: string;
}> = [
  {
    id: 'staff', icon: 'settings', title: '管理人员', sub: '管理员 · 教务人员',
    detail: '管理员进控台，教务人员进档案库。', action: '账号登录',
  },
  {
    id: 'speaker', icon: 'screen', title: '主讲人', sub: '配对码进入讲台',
    detail: '输入控台生成的 6 位配对码，或在讲台设备直接打开配对链接。', action: '输入配对码',
  },
];

/** 未登录首屏：先选身份再进入对应入口；登录后按账号角色自动分流。 */
export function IdentityEntry({ notice, onSelect }: { notice?: string; onSelect: (id: EntryIdentity) => void }) {
  return (
    <main className="admin-login identity-entry" aria-label="选择进入身份">
      <div className="identity-shell">
        <header className="identity-head">
          <div className="admin-login-mark"><Icon name="spark" /></div>
          <div>
            <h1>选择进入身份</h1>
            <p className="muted">mylubaobao</p>
          </div>
        </header>
        {notice && <p className="admin-login-hint" role="status">{notice}</p>}
        <ul className="identity-options">
          {options.map(option => (
            <li key={option.id}>
              <button type="button" className="identity-card" onClick={() => onSelect(option.id)}>
                <span className="identity-card-icon"><Icon name={option.icon} /></span>
                <span className="identity-card-title">{option.title}</span>
                <span className="identity-card-sub">{option.sub}</span>
                <span className="identity-card-detail">{option.detail}</span>
                <span className="identity-card-action">{option.action}<Icon name="chevron" /></span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
