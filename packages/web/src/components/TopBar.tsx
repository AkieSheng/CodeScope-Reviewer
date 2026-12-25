import { useLocale } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import type { DiffMode, OptionalTag, RepoInfo, ThemeId } from '@codescope/shared';
import { diffModes, themeLabels } from '../code-model';
import type { Locale } from '../i18n';
import { TagPill } from './Sidebar';

const icon = { size: 14, strokeWidth: 1.6 };

export function WorkspaceButton({ name, onClick }: { name?: string; onClick: () => void }) {
  const { t } = useLocale();
  return <button className="workspace-switch" title={t('switchWorkspace')} aria-haspopup="dialog" onClick={onClick}>
    <span className="truncate">{name ?? t('openWorkspace')}</span><ChevronDown {...icon} aria-hidden="true" />
  </button>;
}

export function LocaleSelect({ onLocale }: { onLocale: (locale: Locale) => void }) {
  const { locale, t } = useLocale();
  return <select aria-label={t('language')} value={locale} onChange={(event) => onLocale(event.target.value as Locale)}>
    <option value="zh" lang="zh-CN">中文</option>
    <option value="en" lang="en">English</option>
  </select>;
}

export function TopBar(props: {
  repo?: RepoInfo; workspaceName: string; onWorkspace: () => void;
  diff: boolean; diffMode: DiffMode; ignoreWhitespace: boolean; clean: boolean; theme: ThemeId;
  base: string; branches: string[]; commit?: string; onBase: (branch: string) => void;
  left: boolean; right: boolean; changed: boolean; noteCount: number; headTag?: OptionalTag; commitTag?: OptionalTag; fileTag?: OptionalTag;
  canTagCommit: boolean; canTagFile: boolean; canTagSymbol: boolean; symbolTag?: OptionalTag;
  onDiff: (diff: boolean) => void; onDiffMode: (mode: DiffMode) => void; onWhitespace: (ignore: boolean) => void;
  onLocale: (locale: Locale) => void;
  onTheme: (theme: ThemeId) => void; onClean: () => void; onPalette: () => void; onSettings: () => void;
  onTag: (type: OptionalTag['targetType']) => void; onNotes: () => void; onReload: () => void;
  onLeft: () => void; onRight: () => void;
  onSidecar: () => void;
  bracketColors: boolean; indentGuides: boolean;
  onBracketColors: (value: boolean) => void; onIndentGuides: (value: boolean) => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState<'view' | 'tag'>();
  const menus = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menus.current?.contains(event.target)) setOpen(undefined);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); setOpen(undefined); }
    }
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  return <header className="top-bar">
    <div className="brand"><button className="rail-toggle" title={`${t('toggleNavigation')} ([)`} aria-label={t('toggleNavigation')}
      aria-pressed={props.left} onClick={props.onLeft}>[</button><strong>CodeScope</strong></div>
    <div className="repo-label">
      <WorkspaceButton name={props.workspaceName} onClick={props.onWorkspace} />
      {props.repo?.git.branch && <span className="branch truncate">{props.repo.git.branch}</span>}
      {props.repo?.git.headHash && <code className="repo-head" title={props.repo.git.headSubject ?? props.repo.git.headHash}>
        {props.repo.git.headHash.slice(0, 7)}
      </code>}
      {props.headTag && <TagPill tag={props.headTag} />}
    </div>
    <div className="segmented view-switch" aria-label={t('sourceView')}>
      <button aria-pressed={!props.diff} onClick={() => props.onDiff(false)}>{t('code')}</button>
      <button aria-pressed={props.diff} onClick={() => props.onDiff(true)}>{t('diff')}</button>
    </div>
    <button className="quick-jump" onClick={props.onPalette} aria-label={t('jump')}><Search {...icon} /> <span>{t('jump')}</span><kbd>Ctrl K</kbd></button>
    <div className="toolbar-spacer" />
    {props.changed && <button className="reload-pill" onClick={props.onReload}><span>{t('changed')}</span> · {t('reload')}</button>}
    <div className="toolbar-menu" ref={menus}>
      <div className="menu-anchor">
        <button aria-expanded={open === 'view'} onClick={() => setOpen(open === 'view' ? undefined : 'view')}>{t('view')} <ChevronDown {...icon} /></button>
        {open === 'view' && <div className="popover view-popover">
          <label>{t('language')} <LocaleSelect onLocale={props.onLocale} /></label>
          <label>{t('theme')} <select aria-label={t('theme')} value={props.theme} onChange={(event) => props.onTheme(event.target.value as ThemeId)}>
            {Object.entries(themeLabels).map(([id, label]) => <option value={id} key={id}>{id === 'system' ? t('system') : label}</option>)}
          </select></label>
          <label>{t('diff')} <select aria-label={t('diffMode')} value={props.diffMode} onChange={(event) => props.onDiffMode(event.target.value as DiffMode)}>
            {diffModes.filter((id) => id !== 'commit' || props.commit || props.diffMode === 'commit')
              .map((id) => <option value={id} key={id}>{t(id)}</option>)}
          </select></label>
          {props.diffMode === 'branch' && <label>{t('base')} <select aria-label={t('baseBranch')} value={props.base} disabled={!props.branches.length}
            onChange={(event) => props.onBase(event.target.value)}>
            {!props.branches.length && <option value="">{t('noBaseBranch')}</option>}
            {props.branches.map((branch) => <option key={branch}>{branch}</option>)}
          </select></label>}
          <label className="checkbox-label"><input type="checkbox" checked={props.ignoreWhitespace}
            onChange={(event) => props.onWhitespace(event.target.checked)} /> {t('ignoreWhitespace')}</label>
          <label className="checkbox-label"><input type="checkbox" checked={props.bracketColors}
            onChange={(event) => props.onBracketColors(event.target.checked)} /> {t('bracketColors')}</label>
          <label className="checkbox-label"><input type="checkbox" checked={props.indentGuides}
            onChange={(event) => props.onIndentGuides(event.target.checked)} /> {t('indentGuides')}</label>
          <button className="popover-action" onClick={() => { setOpen(undefined); props.onSettings(); }}>{t('settings')}</button>
          <button className="popover-action" onClick={() => { setOpen(undefined); props.onSidecar(); }}>{t('sidecarMenu')}</button>
        </div>}
      </div>
      <div className="menu-anchor">
        <button aria-expanded={open === 'tag'} onClick={() => setOpen(open === 'tag' ? undefined : 'tag')}>{t('tag')}</button>
        {open === 'tag' && <div className="popover tag-popover">
          <button disabled={!props.canTagFile} onClick={() => { setOpen(undefined); props.onTag('file'); }}>
            {t('file')} {props.fileTag && <TagPill tag={props.fileTag} />}
          </button>
          {props.canTagSymbol && <button onClick={() => { setOpen(undefined); props.onTag('symbol'); }}>
            {t('symbol')} {props.symbolTag && <TagPill tag={props.symbolTag} />}
          </button>}
          <button disabled={!props.canTagCommit} onClick={() => { setOpen(undefined); props.onTag('commit'); }}>
            {t('commit')} {props.commitTag && <TagPill tag={props.commitTag} />}
          </button>
        </div>}
      </div>
    </div>
    <button title={`${t('toggleClean')} (Z)`} aria-pressed={props.clean} onClick={props.onClean}>{t('clean')}</button>
    <button onClick={props.onNotes}>{t('notes')} <span className="count">({props.noteCount})</span></button>
    <button className="rail-toggle" title={`${t('toggleInspector')} (])`} aria-label={t('toggleInspector')} aria-pressed={props.right}
      onClick={props.onRight}>]</button>
  </header>;
}
