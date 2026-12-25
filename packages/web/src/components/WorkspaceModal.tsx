import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, Folder, FolderOpen } from 'lucide-react';
import type { WorkspacesView } from '@codescope/shared';
import { api, fileQuery, requestErrorText } from '../api';
import { useLocale } from '../i18n';
import { Modal } from './Modal';

interface Directories {
  path: string | null;
  parent: string | null;
  directories: Array<{ name: string; path: string }>;
}

export function WorkspaceModal({ view, onChange, onClose }: {
  view: WorkspacesView;
  onChange: (view: WorkspacesView, opened: boolean) => void;
  onClose?: () => void;
}) {
  const { locale, t } = useLocale();
  const pathId = useId();
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [unsupported, setUnsupported] = useState(false);
  const [dirs, setDirs] = useState<Directories>();
  const picker = useRef<AbortController>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => () => picker.current?.abort(), []);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try { await action(); }
    catch (failure) { setError(failure); }
    finally { setBusy(false); }
  }

  async function open(path: string) {
    setInput(path);
    const next = await api<WorkspacesView>('workspaces/open', { method: 'POST', body: { path } });
    onChange(next, true);
  }

  async function list(path?: string) {
    setDirs(await api<Directories>(path ? `workspaces/dirs?${fileQuery(path)}` : 'workspaces/dirs'));
  }

  async function browse() {
    const controller = new AbortController();
    picker.current = controller;
    setPicking(true);
    const selected = await api<{ path: string | null; unsupported?: boolean }>('workspaces/browse',
      { method: 'POST', signal: controller.signal }).catch((error: unknown) => {
      if (!controller.signal.aborted) throw error;
    }).finally(() => {
      picker.current = null;
      if (!controller.signal.aborted) setPicking(false);
    });
    if (!selected || controller.signal.aborted) return;
    if (selected.path) await open(selected.path);
    else if (selected.unsupported) {
      setUnsupported(true);
      if (!dirs) await list();
    }
  }

  const content = <div className="workspace-picker">
    <form onSubmit={(event) => { event.preventDefault(); if (input.trim() && !busy) void run(() => open(input.trim())); }}>
      <label htmlFor={pathId}>{t('workspacePath')}</label>
      <div className="workspace-path-row">
        <input id={pathId} placeholder={String.raw`C:\path\to\repo`} value={input} spellCheck={false}
          disabled={busy} onChange={(event) => setInput(event.target.value)} />
        <button className="primary" disabled={busy || !input.trim()}>{t('openFolder')}</button>
      </div>
    </form>
    <div className="workspace-actions">
      <button className="outlined" disabled={busy} onClick={() => void run(browse)}>
        <FolderOpen size={15} aria-hidden="true" /> {t('browseFolder')}
      </button>
      {picking && <button className="subtle-button" onClick={() => { picker.current?.abort(); setPicking(false); }}>{t('cancel')}</button>}
      <button className="subtle-button" disabled={busy} aria-expanded={!!dirs}
        onClick={() => dirs ? setDirs(undefined) : void run(() => list())}>{t('browseInBrowser')}</button>
    </div>
    {unsupported && <p className="muted" role="status">{t('nativePickerUnsupported')}</p>}
    {error !== undefined && <p className="error-text" role="alert">{requestErrorText(error, locale)}</p>}
    {dirs && <div className="workspace-directories" aria-label={t('browseInBrowser')}>
      <div className="workspace-directory-head">
        {dirs.path && (dirs.parent || /^[a-z]:\\$/i.test(dirs.path)) &&
          <button className="subtle-button" disabled={busy} onClick={() => void run(() => list(dirs.parent ?? undefined))}>{t('folderUp')}</button>}
        <span className="truncate" title={dirs.path ?? undefined}>{dirs.path ?? t('driveRoots')}</span>
        {dirs.path && <button className="outlined" disabled={busy} onClick={() => void run(() => open(dirs.path!))}>{t('openFolder')}</button>}
      </div>
      <ul className="workspace-list">
        {dirs.directories.map(({ name, path }) => <li key={path}>
          <button className="workspace-directory" title={path} disabled={busy} onClick={() => void run(() => list(path))}>
            <Folder size={14} aria-hidden="true" /><span className="truncate">{name}</span><ChevronRight size={14} aria-hidden="true" />
          </button>
        </li>)}
        {!dirs.directories.length && <li className="muted">{t('noSubfolders')}</li>}
      </ul>
    </div>}
    <section className="workspace-recent">
      <h2>{t('recentWorkspaces')}</h2>
      {view.recent.length ? <ul className="workspace-list">
        {view.recent.map(({ root, name }) => <li key={root} className="workspace-recent-row">
          <button className="workspace-recent-open" title={root} disabled={busy} onClick={() => void run(() => open(root))}>
            <span className="truncate">{name}</span><small className="truncate muted">{root}</small>
          </button>
          {view.active?.root === root && <span className="tag-pill">{t('activeWorkspace')}</span>}
          <button className="subtle-button" disabled={busy} onClick={() => void run(async () => {
            onChange(await api<WorkspacesView>(`workspaces/recent?${fileQuery(root)}`, { method: 'DELETE' }), false);
          })}>{t('remove')}</button>
        </li>)}
      </ul> : <p className="muted">{t('noRecentWorkspaces')}</p>}
    </section>
  </div>;

  return onClose ? <Modal title={t(view.active ? 'switchWorkspace' : 'openWorkspace')} className="workspace-modal"
    onClose={() => { if (!busy || picker.current) { picker.current?.abort(); onClose(); } }}>{content}</Modal>
    : <section className="workspace-welcome-panel"><h1>{t('openWorkspace')}</h1>{content}</section>;
}
