import type { ReactNode } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import { Mascot } from '../../components/brand/mascot.tsx';
import './entry-shell.css';

/**
 * 入口家族共用壳：全铺淡蓝画布 + 左侧鲁宝宝 + 右侧内容列。
 * 首页 / 管理人员登录 / 主讲人配对 / 主讲人登录 / 学生加入 / 讲台等待六处共用同一只形象与同一套令牌。
 */
export function EntryShell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <main className="entry-screen" aria-label={label}>
      <header className="entry-brand">
        <span className="brand-mark" aria-hidden="true"><Icon name="spark" /></span>
        <span className="brand-copy"><b>mylubaobao</b><span>课堂现场</span></span>
      </header>
      <div className="entry-shell">
        <div className="entry-art">
          <Mascot />
        </div>
        <div className="entry-panel">{children}</div>
      </div>
    </main>
  );
}
