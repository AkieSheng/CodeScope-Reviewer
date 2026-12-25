import { useLocale } from '../i18n';
import { useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import type { SidecarPackage } from '@codescope/shared';
import { api, requestErrorText } from '../api';
import { Modal } from './Modal';

export type SidecarView = { sidecar: SidecarPackage | null; promptTemplate: string };

export function SidecarModal({ view, onChange, onClose, notify }: {
  view?: SidecarView; onChange: (view: SidecarView) => void; onClose: () => void; notify: (message: string) => void;
}) {
  const { locale, t } = useLocale();
  const fileInput = useRef<HTMLInputElement>(null);
  const [json, setJson] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(text?: string) {
    setBusy(true);
    setError('');
    try {
      const next = text === undefined ? await api<SidecarView>('sidecar', { method: 'DELETE' })
        : await api<SidecarView>('sidecar/import', { method: 'POST', body: JSON.parse(text.replace(/^\uFEFF/, '')) });
      onChange(next);
      onClose();
    } catch (failure) { setError(failure instanceof SyntaxError ? t('invalidJson') : requestErrorText(failure, locale)); }
    finally { setBusy(false); }
  }
  async function read(file: File) {
    setBusy(true);
    setError('');
    try {
      if (file.size > 1024 * 1024) { setError(t('sidecarTooLarge')); return; }
      setJson(await file.text());
    } catch { setError(t('fileReadFailed')); }
    finally { setBusy(false); }
  }
  return <Modal title="Sidecar" onClose={onClose}>
    <form className="modal-form" onSubmit={(event) => { event.preventDefault(); void save(json); }}
      onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file && !busy) void read(file);
      }}>
      <p className="muted">{view?.sidecar?.title ?? t('noSidecar')}</p>
      <label>Sidecar JSON<textarea rows={8} value={json} onChange={(event) => setJson(event.target.value)}
        placeholder={t('pasteJson')} /></label>
      <input ref={fileInput} type="file" accept=".json,application/json" hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void read(file);
        }} />
      <div><button type="button" className="outlined" disabled={busy} onClick={() => fileInput.current?.click()}>
        {t('uploadJson')}
      </button></div>
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="button-row">
        <button type="button" className="outlined" disabled={!view?.promptTemplate} onClick={async () => {
          try { await navigator.clipboard.writeText(view!.promptTemplate); notify(t('sidecarPromptCopied')); }
          catch { setError(t('clipboardUnavailable')); }
        }}><Copy size={14} strokeWidth={1.6} /> {t('copySidecarPrompt')}</button>
        {view?.sidecar && <button type="button" className="subtle-button" disabled={busy} onClick={() => void save()}>{t('clearSidecar')}</button>}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={onClose}>{t('cancel')}</button>
        <button className="primary" disabled={busy || !json.trim()}>{t('importSidecar')}</button>
      </div>
    </form>
  </Modal>;
}
