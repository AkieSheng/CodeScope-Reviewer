import { useLocale } from '../i18n';
import { useEffect, useRef } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { X } from 'lucide-react';

export function Modal({ title, children, onClose, className = '' }: {
  title: string; children: ReactNode; onClose: () => void; className?: string;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDialogElement>(null);
  const backdropDown = useRef(false);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  function onBackdrop(event: MouseEvent<HTMLDialogElement>) {
    if (event.target !== event.currentTarget) return false;
    const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  }
  return <dialog ref={ref} className={`modal ${className}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onPointerDown={(event) => { backdropDown.current = onBackdrop(event); }}
    onPointerCancel={() => { backdropDown.current = false; }}
    onClick={(event) => {
      const close = backdropDown.current && onBackdrop(event);
      backdropDown.current = false;
      if (close) onClose();
    }}>
    <header className="modal-header"><h2>{title}</h2><button className="icon-button" aria-label={t('close')} onClick={onClose}>
      <X size={14} strokeWidth={1.6} />
    </button></header>
    {children}
  </dialog>;
}
