import { useLocale } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { AstSymbol, GitCommitEntry, GitOverview, GitStatus, OptionalTag, RepoFileEntry, SidecarGroupItem, SidecarPackage } from '@codescope/shared';
import { api, requestErrorText } from '../api';
import { symbolKey } from '../code-model';

interface Folder { name: string; path: string; folders: Map<string, Folder>; files: RepoFileEntry[] }
const icon = { size: 14, strokeWidth: 1.6 };

function treeFor(files: RepoFileEntry[]): Folder {
  const root: Folder = { name: '', path: '', folders: new Map(), files: [] };
  for (const file of files) {
    let folder = root;
    for (const name of file.relPath.split('/').slice(0, -1)) {
      if (!folder.folders.has(name)) {
        folder.folders.set(name, { name, path: `${folder.path}${name}/`, folders: new Map(), files: [] });
      }
      folder = folder.folders.get(name)!;
    }
    folder.files.push(file);
  }
  return root;
}

export function TagPill({ tag }: { tag: OptionalTag }) {
  const { t } = useLocale();
  return <span className={`tag-pill ${tag.stale ? 'stale' : ''}`} title={tag.label}>{tag.stale ? t('stale') : tag.label}</span>;
}

export function Sidebar({ files, statuses, tags, activeFile, symbols, activeSymbol, sinceExport, onSinceExport, onFile, onSymbol,
  git, revision, selectedCommit, onCommit, sidecar, onSidecar, onGuideItem }: {
  files: RepoFileEntry[]; statuses?: Record<string, GitStatus>; tags: OptionalTag[]; activeFile: string;
  symbols: AstSymbol[]; activeSymbol?: AstSymbol; onFile: (file: string) => void; onSymbol: (symbol: AstSymbol) => void;
  sinceExport: boolean; onSinceExport?: () => void;
  git?: GitOverview; revision: string; selectedCommit?: string; onCommit: (hash: string) => void;
  sidecar?: SidecarPackage | null; onGuideItem: (item: SidecarGroupItem) => void;
  onSidecar: () => void;
}) {
  const { t } = useLocale();
  const [selectedTab, setTab] = useState<'files' | 'outline' | 'gitTab' | 'guide'>('files');
  const tab = selectedTab === 'guide' && !sidecar ? 'files' : selectedTab;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const root = useMemo(() => treeFor(files), [files]);
  const fileAction = useRef(onFile);
  fileAction.current = onFile;
  const fileTags = useMemo(() => new Map(tags.filter((tag) => tag.targetType === 'file')
    .map((tag) => [tag.targetKey, tag])), [tags]);
  const symbolTags = useMemo(() => new Map(tags.filter((tag) => tag.targetType === 'symbol')
    .map((tag) => [tag.targetKey, tag])), [tags]);

  useEffect(() => {
    const parts = activeFile.split('/');
    setExpanded((previous) => new Set([...previous, ...parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/') + '/')]));
  }, [activeFile]);

  const fileRows = useMemo(() => {
    function folderRows(folder: Folder, depth: number): React.ReactNode {
      return <>
        {[...folder.folders.values()].map((child) => {
          const open = expanded.has(child.path);
          return <div key={child.path}>
            <button className="nav-row folder-row" style={{ paddingInlineStart: 12 + depth * 13 }}
              title={child.path} aria-expanded={open} onClick={() => setExpanded((previous) => {
                const next = new Set(previous);
                if (!next.delete(child.path)) next.add(child.path);
                return next;
              })}>{open ? <ChevronDown {...icon} /> : <ChevronRight {...icon} />}<span>{child.name}</span></button>
            {open && folderRows(child, depth + 1)}
          </div>;
        })}
        {folder.files.map((file) => {
          const status = statuses ? Object.hasOwn(statuses, file.relPath) ? statuses[file.relPath] : undefined : file.gitStatus;
          const tag = fileTags.get(file.relPath);
          return <button key={file.relPath} className={`nav-row file-row ${activeFile === file.relPath ? 'current' : ''}`}
            style={{ paddingInlineStart: 29 + depth * 13 }} title={file.relPath}
            aria-current={activeFile === file.relPath ? 'page' : undefined} onClick={() => fileAction.current(file.relPath)}>
            <span>{file.relPath.split('/').at(-1)}</span>
            {(tag || status) && <span className="file-meta">
              {tag && <TagPill tag={tag} />}
              {status && <span className="git-status">{status}</span>}
            </span>}
          </button>;
        })}
      </>;
    }
    return folderRows(root, 0);
  }, [root, expanded, statuses, fileTags, activeFile]);

  function outlineRows(items: AstSymbol[], depth: number): React.ReactNode {
    return items.map((symbol, index) => {
      const tag = symbolTags.get(symbolKey(activeFile, symbol)) ?? symbolTags.get(`${activeFile}::${symbol.name}`);
      return <div key={`${symbol.startLine}:${index}`}>
        <button className={`nav-row outline-row ${activeSymbol === symbol ? 'current' : ''}`}
          style={{ paddingInlineStart: 13 + depth * 14 }} title={symbol.signature} onClick={() => onSymbol(symbol)}>
          <span className="truncate">{symbol.name}</span>{tag && <TagPill tag={tag} />}<span className="muted kind">{t(symbol.kind)}</span>
        </button>
        {symbol.children && outlineRows(symbol.children, depth + 1)}
      </div>;
    });
  }

  return <aside className="sidebar" aria-label={t('repositoryNavigation')}>
    <div className="pane-tabs" role="tablist" aria-label={t('repository')}>
      <button role="tab" aria-selected={tab === 'files'} onClick={() => setTab('files')}>{t('files')}</button>
      <button role="tab" aria-selected={tab === 'outline'} onClick={() => setTab('outline')}>{t('outline')}</button>
      <button role="tab" aria-selected={tab === 'gitTab'} onClick={() => setTab('gitTab')}>{t('gitTab')}</button>
      {sidecar && <button role="tab" aria-selected={tab === 'guide'} onClick={() => setTab('guide')}>{t('guide')}</button>}
    </div>
    {tab === 'files' && onSinceExport && <div className="sidebar-filters">
      <button className="tag-pill" aria-pressed={sinceExport} onClick={onSinceExport}>{t('sinceExport')}</button>
    </div>}
    <div className="pane-scroll" role="tabpanel">
      {tab === 'files' ? files.length ? <div className="nav-tree">{fileRows}</div> : <p className="pane-empty">{t('noFiles')}</p>
        : tab === 'outline' ? symbols.length ? outlineRows(symbols, 0) : <p className="pane-empty">{t('noSymbols')}</p>
          : tab === 'gitTab' ? <GitPane git={git} revision={revision} tags={tags} selectedCommit={selectedCommit} onCommit={onCommit}
            changedFiles={selectedCommit && statuses ? fileRows : undefined} changedCount={files.length} />
          : sidecar && <div className="sidecar-guide">
            <h2>{sidecar.title}</h2>
            {sidecar.summary && <p>{sidecar.summary}</p>}
            {sidecar.groups.map((group) => <section key={group.id}>
              <h3>{group.title}</h3>
              {group.rationale && <p>{group.rationale}</p>}
              {group.items.map((item, index) => <button key={index} className="guide-item" onClick={() => onGuideItem(item)}>
                <strong>{item.symbol ?? item.file}</strong>
                {(item.symbol || item.startLine) && <code className="muted">
                  {item.symbol && item.file}{item.startLine && ` ${t('lineNumber', item.endLine && item.endLine !== item.startLine ? `${item.startLine}–${item.endLine}` : item.startLine)}`}
                </code>}
                {item.note && <span>{item.note}</span>}
              </button>)}
            </section>)}
            {!sidecar.groups.length && <button className="outlined" onClick={onSidecar}>{t('sidecarMenu')}</button>}
          </div>}
    </div>
  </aside>;
}

function commitRails(commits: GitCommitEntry[]) {
  const lanes: Array<string | null> = [];
  const x = (lane: number) => 6 + lane * 9;
  const rows = commits.map(({ hash, parents }) => {
    const incoming = lanes.indexOf(hash);
    const lane = incoming < 0 ? vacant() : incoming;
    const dot = x(lane);
    let path = lanes.map((value, index) => !value || index === lane ? '' : `M${x(index)} 0V64`).join(' ');
    if (incoming >= 0) path += ` M${dot} 0V32`;
    lanes[lane] = null;
    parents.forEach((parent, index) => {
      const existing = lanes.indexOf(parent);
      const next = existing >= 0 ? existing : index === 0 ? lane : vacant();
      lanes[next] = parent;
      path += next === lane ? ` M${dot} 32V64` : ` M${dot} 32Q${x(next)} 32 ${x(next)} 50V64`;
    });
    return { dot, path };
  });
  return { rows, width: Math.max(12, lanes.length * 9 + 3) };

  function vacant() {
    const empty = lanes.indexOf(null);
    return empty < 0 ? lanes.length : empty;
  }
}

function GitPane({ git, revision, tags, selectedCommit, onCommit, changedFiles, changedCount }: {
  git?: GitOverview; revision: string; tags: OptionalTag[]; selectedCommit?: string; onCommit: (hash: string) => void;
  changedFiles?: React.ReactNode; changedCount: number;
}) {
  const { locale, t } = useLocale();
  const [state, setState] = useState<{ key: string; commits?: GitCommitEntry[]; error?: Error }>();
  const key = `${revision}:${git?.headHash ?? ''}`;
  const active = state?.key === key ? state : undefined;
  const rails = useMemo(() => commitRails(active?.commits ?? []), [active?.commits]);
  useEffect(() => {
    if (!git?.headHash) return;
    const controller = new AbortController();
    void api<GitCommitEntry[]>('git/log', { signal: controller.signal }).then((commits) => {
      if (!controller.signal.aborted) setState({ key, commits });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setState({ key, error });
    });
    return () => controller.abort();
  }, [git?.headHash, key]);

  if (!git) return <p className="pane-empty">{t('loading')}</p>;
  if (!git.isGitRepo) return <p className="pane-empty">{t('noGitRepo')}</p>;
  const commitTags = new Map(tags.filter(({ targetType }) => targetType === 'commit').map((tag) => [tag.targetKey, tag]));
  return <>
    <div className="git-summary">
      <code className="truncate" title={git.branch ?? undefined}>{git.branch ?? t('detachedHead')}</code>
      <div className="muted">{t('working')} <code>{Object.keys(git.workingStatusMap).length}</code>
        <span aria-hidden="true"> · </span>{t('staged')} <code>{Object.keys(git.stagedStatusMap).length}</code></div>
    </div>
    {changedFiles && <details className="commit-files" open>
      <summary>{t('changedFiles')} <code>{changedCount}</code></summary>
      <div>{changedCount ? changedFiles : <p className="pane-empty">{t('noChanges')}</p>}</div>
    </details>}
    {active?.error ? <p className="pane-empty" role="status">{requestErrorText(active.error, locale)}</p> :
      git.headHash && !active ? <p className="pane-empty" role="status">{t('loading')}</p> :
        !active?.commits?.length ? <p className="pane-empty">{t('noCommits')}</p> :
          <ol className="git-log" aria-label={t('recentCommits')}>{active.commits.map((entry, index) => {
            const { dot, path } = rails.rows[index]!;
            const tag = commitTags.get(entry.hash);
            return <li key={entry.hash}>
              <button className="commit-row" aria-current={entry.hash === selectedCommit ? 'true' : undefined}
                title={`${entry.shortHash} ${entry.subject}`} onClick={() => onCommit(entry.hash)}>
                <svg className="commit-rail" aria-hidden="true" width={Math.min(rails.width, 72)} height="64" viewBox={`0 0 ${rails.width} 64`} preserveAspectRatio="none">
                  <path d={path} vectorEffect="non-scaling-stroke" /><circle cx={dot} cy="32" r={entry.parents.length > 1 ? 3.8 : 2.8} />
                </svg>
                <span className="commit-text">
                  <span className="commit-refs"><code>{entry.shortHash}</code>
                    {entry.refs.map((ref) => <span className="tag-pill" key={ref} title={ref}>{ref}</span>)}
                    {tag && <TagPill tag={tag} />}</span>
                  <span className="truncate commit-subject">{entry.subject}</span>
                  <span className="commit-meta muted"><span className="truncate">{entry.author}</span>
                    <time dateTime={entry.date}>{entry.date.slice(0, 10)}</time></span>
                </span>
              </button>
            </li>;
          })}</ol>}
  </>;
}
