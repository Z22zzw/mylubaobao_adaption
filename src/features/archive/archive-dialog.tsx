import type { ComponentProps } from 'react';
import { Dialog } from '../../components/ui/dialog.tsx';

export function ArchiveDialog(props: ComponentProps<typeof Dialog>) {
  return <Dialog {...props} initialFocus="[data-archive-initial-focus]" />;
}
