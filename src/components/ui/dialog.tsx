import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { IconButton } from './controls.tsx';
import './dialog.css';

export function Dialog({
  label, open, onDismiss, busy = false, wide = false, className = '', initialFocus = '[data-dialog-initial-focus]', children,
}: {
  label: string;
  open: boolean;
  onDismiss: () => void;
  busy?: boolean;
  wide?: boolean;
  className?: string;
  initialFocus?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>(initialFocus)?.focus({ preventScroll: true });
    }
    else if (!open && dialog.open) dialog.close();
  }, [open, initialFocus]);

  return (
    <dialog ref={ref} className={['ui-dialog', wide ? 'ui-dialog-wide' : '', className].filter(Boolean).join(' ')} aria-label={label}
      onCancel={(event) => { event.preventDefault(); if (!busy) onDismiss(); }}>
      <header className="ui-dialog-heading">
        <h2>{label}</h2>
        <IconButton icon="close" label={`关闭${label}`} onClick={onDismiss} disabled={busy} />
      </header>
      <div className="ui-dialog-content">{children}</div>
    </dialog>
  );
}
