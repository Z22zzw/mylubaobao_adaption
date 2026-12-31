import type { ComponentPropsWithRef, ComponentPropsWithoutRef, ReactNode } from 'react';
import { Icon } from './icon.tsx';
import type { IconName } from './icon.tsx';

type NativeButton = ComponentPropsWithRef<'button'>;

export function Button({
  type = 'button', variant = 'default', icon, children, className = '', ...props
}: NativeButton & { variant?: 'primary' | 'default'; icon?: IconName }) {
  return (
    <button type={type} className={`btn ${variant === 'primary' ? 'primary' : ''} ${className}`} {...props}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

export function IconButton({
  type = 'button', icon, label, className = '', title = label, ...props
}: NativeButton & { icon: IconName; label: string }) {
  return (
    <button type={type} className={`icon-btn ${className}`} title={title} aria-label={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export function Field({ className = '', ...props }: ComponentPropsWithoutRef<'input'>) {
  return <input className={`field ${className}`} {...props} />;
}

export function Select({ className = '', ...props }: ComponentPropsWithoutRef<'select'>) {
  return <select className={`field ${className}`} {...props} />;
}

type SwitchProps = {
  label: string;
  checked: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
};

export function Switch({ label, checked, onChange, disabled, describedBy }: SwitchProps) {
  return (
    <button type="button" className="switch" role="switch" aria-label={label} aria-checked={checked}
      aria-describedby={describedBy} disabled={disabled} onClick={() => onChange?.(!checked)} />
  );
}

export function Segmented<T extends string>({
  label, value, options, onChange, disabled = false,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(option => (
        <button key={option.value} type="button" aria-pressed={value === option.value} disabled={disabled}
          onClick={() => { if (option.value !== value) onChange(option.value); }}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="empty-state">{children}</div>;
}
