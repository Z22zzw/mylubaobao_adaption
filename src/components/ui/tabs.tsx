import type { KeyboardEvent } from 'react';

type Props = {
  label: string;
  items: readonly { id: string; label: string }[];
  value: string;
  onChange: (id: string) => void;
};

// 左侧分类导航（role=tablist，纵向）；档案库与设置共用，替代原来的顶部横排 Tab。
export function Tabs({ label, items, value, onChange }: Props) {
  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight': next = (index + 1) % items.length; break;
      case 'ArrowUp':
      case 'ArrowLeft': next = (index + items.length - 1) % items.length; break;
      case 'Home': next = 0; break;
      case 'End': next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const tab = items[next];
    document.getElementById(`${tab.id}-tab`)?.focus();
    onChange(tab.id);
  }

  return (
    <div className="category-nav" role="tablist" aria-label={label} aria-orientation="vertical">
      {items.map((item, index) => (
        <button key={item.id} type="button" className="category-tab" role="tab" id={`${item.id}-tab`}
          aria-selected={value === item.id} aria-controls={`${item.id}-panel`}
          tabIndex={value === item.id ? 0 : -1}
          onClick={() => onChange(item.id)} onKeyDown={(event) => moveFocus(event, index)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}
