import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { IconButton } from './controls.tsx';

type Props = {
  label: string;
  open: boolean;
  onClose: () => void;
  className?: string;
  children: ReactNode;
};

export function Drawer({ label, open, onClose, className = '', children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // 关闭按钮直接回调，不依赖异步的 close 事件；Esc 触发的原生 close 事件在弹窗确实已关时才回调，
  // 避免「刚关闭又立刻打开」时迟到的 close 事件把新打开的面板关掉。
  function close() {
    const dialog = ref.current;
    if (dialog?.open) dialog.close();
    onClose();
  }

  return (
    <dialog ref={ref} className={`drawer ${className}`} aria-label={label}
      onClose={(event) => { if (!event.currentTarget.open) onClose(); }}>
      <header className="drawer-head">
        <h2>{label}</h2>
        <IconButton label={`关闭${label}`} icon="close" onClick={close} />
      </header>
      <div className="drawer-content">{children}</div>
    </dialog>
  );
}
