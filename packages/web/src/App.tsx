import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AstSymbol, Diagnostic, DiffMode, EgoGraphKind, EgoGraphNode, ExplainRequest, ExportSnapshot, FileAst, FileDiff, GitStatus,
  LodMode, NormalizedDocument, OptionalTag, RepoConventions, RepoInfo, ReviewNote, SelectionSkeleton, SettingsView,
  SidecarGroupItem, SidecarSymbolNote, SliceResponse, SymbolMatch, SymbolRelations, ThemeId, WorkspaceSummary, WorkspacesView,
} from '@codescope/shared';
import { languageForPath, sourceLines } from '@codescope/shared';
import { api, fileQuery, requestErrorText, setRequestWorkspace } from './api';
import { changedPaths, diffContext, diffModes, ideUrl, observeDisk, symbolKey, themeLabels } from './code-model';
import type { CodeTarget, Highlight } from './code-model';
import { CodeView } from './components/CodeView';
import type { Jump } from './components/CodeView';
import { CommandPalette, flattenSymbols } from './components/CommandPalette';
import { Inspector } from './components/Inspector';
import type { InspectorTab, NoteDraft } from './components/Inspector';
import { Modal } from './components/Modal';
import { SettingsModal } from './components/SettingsModal';
import { SidecarModal } from './components/SidecarModal';
import type { SidecarView } from './components/SidecarModal';
import { Sidebar, TagPill } from './components/Sidebar';
import { LocaleSelect, TopBar, WorkspaceButton } from './components/TopBar';
import { WorkspaceModal } from './components/WorkspaceModal';
import { LocaleContext, localeKey, savedLocale, translate, useLocale } from './i18n';
import type { Locale } from './i18n';
import { EditorPanes, Workspace } from './panes';
import { useExplanation } from './use-explanation';
import type { Explanation } from './use-explanation';

const noSymbols: AstSymbol[] = [];
interface DiffOptions { diffMode: DiffMode; base: string; commit: string; ignoreWhitespace: boolean }
interface Location extends DiffOptions { file: string; line: number; rowId?: string; symbol?: string; diff: boolean }
const emptyLocation: Location = { file: '', line: 1, diff: false, diffMode: 'working', base: '', commit: '', ignoreWhitespace: false };
interface DiskStatus { fingerprint: string }
interface SnapshotStatus { snapshot: ExportSnapshot | null; changedSinceExport: string[] }
type Overlay = 'settings' | 'jump' | 'sidecar' | OptionalTag['targetType'];
const lodModes = ['skeleton', 'diff', 'full'] as const satisfies readonly LodMode[];
const editorLabels = { Code: 'code', Graph: 'graph', Split: 'split' } as const;
const riskLabels = { Struct: 'riskStruct', Logic: 'riskLogic', Whitespace: 'riskWhitespace' } as const;
const GraphView = lazy(() => import('./components/GraphView'));
type EditorView = 'Code' | 'Graph' | 'Split';
interface GraphFocus { filePath: string; name?: string; line?: number; depth: number; skipUp?: number; skipDown?: number }

function readLocation(): Location {
  const query = new URLSearchParams(location.search);
  const line = Number(query.get('line'));
  const mode = query.get('mode') ?? '';
  return { file: query.get('file') ?? '', line: Number.isSafeInteger(line) && line > 0 ? line : 1,
    rowId: typeof history.state?.rowId === 'string' ? history.state.rowId : undefined,
    symbol: typeof history.state?.symbol === 'string' ? history.state.symbol : undefined,
    diff: query.get('view') === 'diff', diffMode: diffModes.find((id) => id === mode) ?? 'working',
    base: query.get('base') ?? '', commit: query.get('commit') ?? '', ignoreWhitespace: query.get('ignoreWhitespace') === '1' };
}

function writeLocation(point: Location, replace: boolean, workspaceRoot: string) {
  const url = new URL(location.href);
  if (point.file) url.searchParams.set('file', point.file);
  else url.searchParams.delete('file');
  if (point.file) url.searchParams.set('line', String(point.line));
  else url.searchParams.delete('line');
  for (const [key, value] of Object.entries({ view: point.diff ? 'diff' : '', mode: point.diffMode === 'working' ? '' : point.diffMode,
    base: point.base, commit: point.commit, ignoreWhitespace: point.ignoreWhitespace ? '1' : '' })) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  history[replace ? 'replaceState' : 'pushState']({ rowId: point.rowId, symbol: point.symbol, workspaceRoot }, '', url);
}

function savedTheme(): ThemeId {
  try {
    const saved = localStorage.getItem('codescope.theme');
    if (saved === 'dark') return 'github-dark-default';
    if (saved === 'light') return 'github-light-default';
    if (saved && Object.hasOwn(themeLabels, saved)) return saved as ThemeId;
  } catch {}
  return 'system';
}

function enclosingSymbol(symbols: AstSymbol[], start: number, end: number) {
  return symbols.reduce<AstSymbol | undefined>((best, symbol) => {
    if (symbol.startLine > start || symbol.endLine < end) return best;
    return !best || symbol.endLine - symbol.startLine <= best.endLine - best.startLine ? symbol : best;
  }, undefined);
}

export function App() {
  const [locale, setLocale] = useState(savedLocale);
  const t = useMemo(() => translate(locale), [locale]);
  const [workspaces, setWorkspaces] = useState<WorkspacesView>();
  const [workspaceError, setWorkspaceError] = useState<unknown>();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [theme, setTheme] = useState(savedTheme);
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const resolvedTheme = theme === 'system' ? systemDark ? 'github-dark-default' : 'github-light-default' : theme;
  const dark = ['github-dark-default', 'dark-plus', 'one-dark-pro', 'catppuccin-mocha'].includes(resolvedTheme);
  const root = workspaces?.active?.root;

  useLayoutEffect(() => {
    window.document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    try { localStorage.setItem(localeKey, locale); } catch {}
  }, [locale]);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setSystemDark(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  useLayoutEffect(() => {
    window.document.documentElement.dataset.theme = resolvedTheme;
    window.document.documentElement.dataset.scheme = dark ? 'dark' : 'light';
    try { localStorage.setItem('codescope.theme', theme); } catch {}
  }, [dark, resolvedTheme, theme]);
  useLayoutEffect(() => { setRequestWorkspace(root); }, [root]);
  useEffect(() => {
    const controller = new AbortController();
    void api<WorkspacesView>('workspaces', { signal: controller.signal }).then((view) => {
      if (controller.signal.aborted) return;
      const root = view.active?.root;
      if (root) {
        if (typeof history.state?.workspaceRoot === 'string' && history.state.workspaceRoot !== root) {
          writeLocation(emptyLocation, true, root);
        } else {
          history.replaceState({ ...history.state, workspaceRoot: root }, '');
        }
      }
      setWorkspaces(view);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setWorkspaceError(error); });
    return () => controller.abort();
  }, []);

  function updateWorkspaces(next: WorkspacesView, opened: boolean) {
    if (next.active && root !== next.active.root) {
      writeLocation(emptyLocation, true, next.active.root);
      setWorkspaceRevision((value) => value + 1);
    }
    setWorkspaces(next);
    if (opened) setWorkspaceOpen(false);
  }

  useEffect(() => {
    if (!workspaceOpen) return;
    const controller = new AbortController();
    void api<WorkspacesView>('workspaces', { signal: controller.signal }).then((view) => {
      if (!controller.signal.aborted) updateWorkspaces(view, false);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setWorkspaceError(error); });
    return () => controller.abort();
  }, [workspaceOpen]);

  return <LocaleContext.Provider value={locale}>
    {workspaces?.active ? <WorkspaceApp key={workspaces.active.root} workspace={workspaces.active} workspaceRevision={workspaceRevision}
      theme={theme} resolvedTheme={resolvedTheme} onTheme={setTheme} onLocale={setLocale}
      workspaceOpen={workspaceOpen} onWorkspace={() => setWorkspaceOpen(true)} />
      : <div className="app">
        <header className="top-bar workspace-top-bar"><div className="brand"><strong>CodeScope</strong></div>
          <WorkspaceButton onClick={() => setWorkspaceOpen(true)} />
          <div className="toolbar-spacer" /><LocaleSelect onLocale={setLocale} />
        </header>
        <main className="workspace-welcome">
          {workspaces ? <WorkspaceModal view={workspaces} onChange={updateWorkspaces} />
            : workspaceError ? <p role="alert">{requestErrorText(workspaceError, locale)}</p>
              : <p role="status">{t('loading')}</p>}
        </main>
      </div>}
    {workspaceOpen && workspaces && <WorkspaceModal view={workspaces} onChange={updateWorkspaces} onClose={() => setWorkspaceOpen(false)} />}
  </LocaleContext.Provider>;
}

function WorkspaceApp({ workspace, workspaceRevision, theme, resolvedTheme, onTheme, onLocale, workspaceOpen, onWorkspace }: {
  workspace: WorkspaceSummary; workspaceRevision: number; theme: ThemeId; resolvedTheme: Exclude<ThemeId, 'system'>;
  onTheme: (theme: ThemeId) => void; onLocale: (locale: Locale) => void; workspaceOpen: boolean; onWorkspace: () => void;
}) {
  const { locale, t } = useLocale();
  const [point, setPoint] = useState(readLocation);
  const [jump, setJump] = useState<Jump>(() => ({ line: point.line, rowId: point.rowId, id: 0 }));
  const [repo, setRepo] = useState<RepoInfo>();
  const [repoError, setRepoError] = useState<Error>();
  const [indexedRevision, setIndexedRevision] = useState('');
  const [reloadCount, setReloadCount] = useState(0);
  const revision = `${workspaceRevision}:${reloadCount}`;
  const [fileState, setFileState] = useState<{ key: string; document?: NormalizedDocument; ast?: FileAst; error?: Error }>();
  const [diffState, setDiffState] = useState<{ key: string; diff?: FileDiff; error?: Error }>();
  const [diffFiles, setDiffFiles] = useState<{ key: string; files?: Record<string, GitStatus>; error?: Error }>();
  const [snapshot, setSnapshot] = useState<SnapshotStatus>();
  const [sinceExport, setSinceExport] = useState(false);
  const [lod, setLod] = useState<LodMode>('full');
  const [notes, setNotes] = useState<ReviewNote[]>([]);
  const [tags, setTags] = useState<OptionalTag[]>([]);
  const [settings, setSettings] = useState<SettingsView>();
  const [sidecarView, setSidecarView] = useState<SidecarView>();
  const [guideItem, setGuideItem] = useState<SidecarGroupItem>();
  const [conventions, setConventions] = useState<RepoConventions>();
  const [changed, setChanged] = useState(false);
  const disk = useRef<{ baseline?: string; latest?: string }>({});
  const { diff, diffMode, commit, ignoreWhitespace } = point;
  const [clean, setClean] = useState(false);
  const [bracketColors, setBracketColors] = useState(false);
  const [indentGuides, setIndentGuides] = useState(false);
  const [editorView, setEditorView] = useState<EditorView>('Code');
  const [sideBySide, setSideBySide] = useState(false);
  const [graphKind, setGraphKind] = useState<EgoGraphKind>('calls');
  const [graphAnchor, setGraphAnchor] = useState<GraphFocus>();
  const [symbolHint, setSymbolHint] = useState<string>();
  const [diagnosticState, setDiagnosticState] = useState<{ key: string; items: Diagnostic[] }>();
  const [checkerRuns, setCheckerRuns] = useState(0);
  const [runningCheckers, setRunningCheckers] = useState(false);
  const [left, setLeft] = useState(true);
  const [right, setRight] = useState(true);
  const [overlay, setOverlay] = useState<Overlay>();
  const [tab, setTab] = useState<InspectorTab>(() => point.symbol ? 'Symbol' : 'Explain');
  const [identifier, setIdentifier] = useState<{ key: string; name: string; line: number }>();
  const [relationsState, setRelationsState] = useState<{ key: string; data?: SymbolRelations; error?: Error }>();
  const [draft, setDraft] = useState<NoteDraft>();
  const [message, setMessage] = useState('');
  const toastTimer = useRef<number>(0);
  const [hoverStep, setHoverStep] = useState<Highlight>();
  const [activeStep, setActiveStep] = useState<{ input: ExplainRequest; target: Highlight }>();
  const [codePoint, setCodePoint] = useState<{ line: number; rowId?: string }>();
  const [selected, setSelected] = useState<{ key: string; target: CodeTarget }>();
  const [granularity, setGranularity] = useState<NonNullable<ExplainRequest['granularity']>>('block');
  const [tier, setTier] = useState<NonNullable<ExplainRequest['tier']>>('fast');
  const [includeConventions, setIncludeConventions] = useState<boolean>();
  const [localSlice, setLocalSlice] = useState<{ key: string; slice: SliceResponse }>();
  const explanation = useExplanation();
  const branches = repo?.git.branches.filter((branch) => branch !== repo.git.branch) ?? [];
  const base = point.base || repo?.git.defaultBaseBranch || branches[0] || '';
  const historical = diffMode !== 'working' && diffMode !== 'staged';
  const hasWorkingChanges = !!repo && Object.hasOwn(repo.git.workingStatusMap, point.file);
  const modeForCanvas = diff ? diffMode : hasWorkingChanges ? 'working' : 'staged';
  const diffParams = new URLSearchParams({ mode: modeForCanvas, ...(modeForCanvas === 'branch' && base && { base }),
    ...(modeForCanvas === 'commit' && commit && { commit }) });
  const diffFilesKey = `${revision}:${diffParams}`;
  const fileKey = `${revision}:${point.file}`;
  const diffKey = `${fileKey}:${diffParams}:${ignoreWhitespace}`;
  const loadedFile = fileState?.key === fileKey ? fileState : undefined;
  const loadedDiff = diffState?.key === diffKey ? diffState : undefined;
  const document = loadedFile?.document;
  const lines = useMemo(() => document ? sourceLines(document.content) : [], [document]);
  const ast = loadedFile?.ast;
  const symbols = ast?.symbols ?? noSymbols;
  const flatSymbols = useMemo(() => flattenSymbols(symbols), [symbols]);
  const clicked = !diff && identifier?.key === fileKey ? identifier : undefined;
  const symbol = clicked ? flatSymbols.find((candidate) => candidate.name === clicked.name && candidate.startLine === clicked.line) :
    flatSymbols.find((candidate) => point.symbol === symbolKey(point.file, candidate)) ??
    flatSymbols.find((candidate) => candidate.name === symbolHint && candidate.startLine === point.line) ??
    enclosingSymbol(flatSymbols, point.line, point.line);
  const relationTarget = clicked ?? (symbol && { name: symbol.name, line: symbol.startLine });
  const relationsQuery = relationTarget && point.file ? new URLSearchParams({ path: point.file,
    name: relationTarget.name, line: String(relationTarget.line), ...(!clicked && symbol && { kind: symbol.kind }),
  }).toString() : '';
  const relationsKey = `${fileKey}:${relationsQuery}`;
  const loadedRelations = relationsState?.key === relationsKey ? relationsState : undefined;
  const sidecar = sidecarView?.sidecar;
  const windowsRepo = !!repo && /^(?:[a-z]:|\\\\)/i.test(repo.root);
  const samePath = (file: string, target: string) => windowsRepo ? file.toLowerCase() === target.toLowerCase() : file === target;
  const guideSymbol = guideItem?.file === point.file ? guideItem.symbol : undefined;
  const sidecarNotes: SidecarSymbolNote[] = [];
  if (sidecar) {
    const keys = [guideSymbol && `${point.file}::${guideSymbol}`, symbol && symbolKey(point.file, symbol),
      symbol && `${point.file}::${symbol.name}`].filter(Boolean);
    const symbolNote = keys.map((key) => {
      if (!key) return undefined;
      if (Object.hasOwn(sidecar.symbols, key)) return sidecar.symbols[key];
      const separator = key.indexOf('::');
      const match = windowsRepo && Object.keys(sidecar.symbols).find((candidate) => {
        const index = candidate.indexOf('::');
        return candidate.slice(index) === key.slice(separator) && samePath(candidate.slice(0, index), key.slice(0, separator));
      });
      return match ? sidecar.symbols[match] : undefined;
    }).find(Boolean);
    if (symbolNote) sidecarNotes.push(symbolNote);
    sidecarNotes.push(...(sidecar.ranges ?? []).filter(({ file, startLine, endLine }) =>
      samePath(file, point.file) && point.line >= startLine && point.line <= endLine));
  }
  const graphSymbol = graphKind === 'files' ? undefined : enclosingSymbol(flatSymbols.filter(({ kind }) => graphKind === 'calls'
    ? kind === 'function' || kind === 'method' : ['class', 'struct', 'interface', 'enum', 'alias'].includes(kind)), point.line, point.line);
  const graphTarget = graphKind === 'files' ? undefined : clicked ?? (symbol && (point.symbol || symbolHint) ?
    { name: symbol.name, line: symbol.startLine } : graphSymbol && { name: graphSymbol.name, line: graphSymbol.startLine });
  const graphFocus: GraphFocus = graphAnchor ?? { filePath: point.file, ...graphTarget, depth: 1 };
  const graphQuery = graphFocus.filePath ? new URLSearchParams({
    kind: graphKind, path: graphFocus.filePath, diffMode, depth: String(graphFocus.depth),
    ...(graphFocus.name && { symbol: graphFocus.name }), ...(graphFocus.line && { line: String(graphFocus.line) }),
    ...(graphFocus.skipUp && { skipUp: String(graphFocus.skipUp) }), ...(graphFocus.skipDown && { skipDown: String(graphFocus.skipDown) }),
    ...(diffMode === 'branch' && base && { base }),
    ...(diffMode === 'commit' && commit && { commit }),
  }).toString() : '';
  const diagnostics = diagnosticState?.key === fileKey ? diagnosticState.items : undefined;
  const diffScope = `${diffParams}:${ignoreWhitespace}:${revision}`;
  const explanationScopes = useRef(new WeakMap<ExplainRequest, DiffOptions & { scope: string }>());
  const entry = explanation.current;
  const entryInView = entry?.input.path === point.file && (entry.input.mode === 'diff') === diff;
  const entryOnCanvas = entryInView && (!diff || explanationScopes.current.get(entry.input)?.scope === diffScope);
  const visibleEntry = entryInView || explanation.pinned ? entry : undefined;
  const current = visibleEntry?.input;
  const selection = selected?.key === (diff ? diffKey : fileKey) ? selected.target : undefined;
  const codeStart = current?.mode === 'code' && current.path === point.file ? current.startLine! : selection?.startLine ?? point.line;
  const codeEnd = current?.mode === 'code' && current.path === point.file ? current.endLine! : selection?.endLine ?? point.line;
  const sliceKey = `${fileKey}:${codeStart}:${codeEnd}`;
  const readSlice = localSlice?.key === sliceKey ? localSlice.slice : undefined;
  const loadedDiffFiles = diffFiles?.key === diffFilesKey ? diffFiles : undefined;
  const statusMap = historical ? loadedDiffFiles?.files
    : repo?.git[diffMode === 'working' ? 'workingStatusMap' : 'stagedStatusMap'];
  const canFilter = diff && diffMode !== 'commit' && !!snapshot?.snapshot;
  const files = useMemo(() => {
    if (!diff) return repo?.files ?? [];
    return changedPaths(statusMap ?? {}, canFilter && sinceExport ? snapshot?.changedSinceExport : undefined)
      .map((relPath) => ({ relPath, language: languageForPath(relPath) }));
  }, [diff, repo, statusMap, canFilter, sinceExport, snapshot]);

  function notify(text: string) {
    clearTimeout(toastTimer.current);
    setMessage(text);
    toastTimer.current = window.setTimeout(() => setMessage(''), 2400);
  }

  function navigate(file: string, line = 1, { rowId, scroll = true, replace = false, smooth = false, ...changes }:
    Partial<Omit<Location, 'file' | 'line'>> & { scroll?: boolean; replace?: boolean; smooth?: boolean } = {}) {
    setGraphAnchor(undefined);
    setSymbolHint(undefined);
    setGuideItem(undefined);
    setIdentifier(undefined);
    const next = { ...point, file, line, rowId, symbol: undefined, ...changes };
    if (Object.keys(next).some((key) => next[key as keyof Location] !== point[key as keyof Location])) {
      writeLocation(next, replace, workspace.root);
      setPoint(next);
    }
    if (scroll) setJump((last) => ({ line, rowId, id: last.id + 1, smooth }));
  }

  function updateView(changes: Partial<DiffOptions & { diff: boolean }>) {
    if (!Object.entries(changes).some(([key, value]) => point[key as keyof Location] !== value)) return;
    navigate(point.file, point.line, changes);
  }

  function reload() {
    disk.current.baseline = disk.current.latest;
    setReloadCount((previous) => previous + 1);
    setChanged(false);
  }

  async function refreshNotes() {
    setNotes(await api<ReviewNote[]>('notes'));
  }

  async function refreshSnapshot(signal?: AbortSignal) {
    const status = await api<SnapshotStatus>('snapshot', { signal });
    if (!signal?.aborted) setSnapshot(status);
  }

  async function runCheckers() {
    setRunningCheckers(true);
    try {
      const { ran } = await api<{ ran: Array<{ name: string; exitCode: number; count: number; error?: string }> }>(
        'checkers/run', { method: 'POST' });
      setCheckerRuns((count) => count + 1);
      const issues = ran.flatMap(({ name, error, exitCode, count }) =>
        error ? [locale === 'zh' ? t('checkerFailed', name) : `${name}: ${error}`] : exitCode && !count ? [t('checkerExit', name, exitCode)] : []);
      if (issues.length) notify(issues.join(' · '));
    } catch (error) { notify(requestErrorText(error, locale)); }
    finally { setRunningCheckers(false); }
  }

  useEffect(() => {
    const restore = () => {
      const foreignWorkspace = history.state?.workspaceRoot !== workspace.root;
      const next = foreignWorkspace ? emptyLocation : readLocation();
      if (foreignWorkspace) writeLocation(next, true, workspace.root);
      setPoint(next);
      setGraphAnchor(undefined);
      setSymbolHint(undefined);
      setGuideItem(undefined);
      setIdentifier(undefined);
      if (next.symbol) { setTab('Symbol'); setRight(true); }
      setJump((previous) => ({ line: next.line, rowId: next.rowId, id: previous.id + 1 }));
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [workspace.root]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  useEffect(() => {
    const controller = new AbortController();
    void api<SidecarView>('sidecar', { signal: controller.signal }).then((view) => {
      if (!controller.signal.aborted) setSidecarView(view);
    }).catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setRepoError(undefined);
    void api<RepoInfo>(reloadCount ? 'repo?force=1' : 'repo', options).then((value) => {
      if (options.signal.aborted) return;
      setRepo(value);
      setIndexedRevision(revision);
    }).catch((error: Error) => {
      if (!options.signal.aborted) setRepoError(error);
    });
    void api<OptionalTag[]>('tags', options).then(setTags).catch(() => {});
    void api<ReviewNote[]>('notes', options).then(setNotes).catch(() => {});
    void api<SettingsView>('settings', options).then(setSettings).catch(() => {});
    void api<RepoConventions>('conventions', options).then(setConventions).catch(() => {});
    void refreshSnapshot(options.signal).catch(() => {});
    let inFlight = false;
    let snapshotNeedsRefresh = false;
    async function check() {
      if (inFlight || window.document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const { fingerprint } = await api<DiskStatus>('disk-status', options);
        if (options.signal.aborted) return;
        const observed = observeDisk(disk.current, fingerprint);
        disk.current = observed;
        setChanged(observed.changed);
        snapshotNeedsRefresh ||= observed.refreshSnapshot;
        if (snapshotNeedsRefresh) {
          await refreshSnapshot(options.signal);
          snapshotNeedsRefresh = false;
        }
      } catch {
        // The next poll retries transient failures.
      } finally { inFlight = false; }
    }
    const interval = window.setInterval(check, 15_000);
    window.addEventListener('focus', check);
    window.document.addEventListener('visibilitychange', check);
    void check();
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener('focus', check);
      window.document.removeEventListener('visibilitychange', check);
    };
  }, [revision]);

  useEffect(() => {
    if (!repo || point.file || diff && diffMode === 'commit') return;
    const file = repo.files.find(({ relPath }) => /^readme\./i.test(relPath)) ??
      repo.files.find(({ language }) => language !== 'plain') ?? repo.files[0];
    if (file) navigate(file.relPath, 1, { replace: true });
  }, [repo, point.file, diff, diffMode]);

  const canReadSource = !diff || !!repo?.files.some(({ relPath, gitStatus }) => relPath === point.file && gitStatus !== 'D');
  useEffect(() => {
    if (!point.file || !canReadSource) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const query = fileQuery(point.file);
    void api<NormalizedDocument>(`file?${query}`, options).then((document) => {
      if (options.signal.aborted) return;
      setFileState({ key: fileKey, document });
      if (document.lineCount && !document.isBinary && !document.tooLarge) {
        void api<FileAst>(`ast?${query}`, options).then((ast) => {
          if (!options.signal.aborted && ast.contentHash === document.contentHash) setFileState({ key: fileKey, document, ast });
        }).catch(() => {});
      }
    }).catch((error: Error) => {
      if (!options.signal.aborted) setFileState({ key: fileKey, error });
    });
    return () => controller.abort();
  }, [point.file, fileKey, canReadSource]);

  useEffect(() => {
    if (!document?.lineCount || !canReadSource) return;
    const controller = new AbortController();
    void api<Diagnostic[]>(`rules/diagnostics?${fileQuery(point.file)}`, { signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) setDiagnosticState({ key: fileKey, items });
    }).catch(() => {});
    return () => controller.abort();
  }, [document, point.file, fileKey, canReadSource, settings, checkerRuns]);

  useEffect(() => {
    if (!guideSymbol || guideItem?.startLine !== undefined || !ast) return;
    const selected = flatSymbols.find((candidate) =>
      candidate.name === guideSymbol || symbolKey(point.file, candidate) === `${point.file}::${guideSymbol}`);
    if (selected) openSymbol(selected);
  }, [ast, flatSymbols, guideItem, guideSymbol, point.file]);

  const hasCodeDiff = hasWorkingChanges || !!repo && Object.hasOwn(repo.git.stagedStatusMap, point.file);
  const canDiff = diff ? (diffMode !== 'branch' || !!base) && (diffMode !== 'commit' || !!commit) : hasCodeDiff;
  const diffQuery = `${diffParams}&ignoreWhitespace=${Number(ignoreWhitespace)}`;
  useEffect(() => {
    if (!point.file || !canDiff || diffMode === 'commit' && diff && (!statusMap || !Object.hasOwn(statusMap, point.file))) return;
    const controller = new AbortController();
    const query = `${fileQuery(point.file)}&${diffQuery}`;
    void api<FileDiff>(`diff?${query}`, { signal: controller.signal }).then((diff) => {
      if (!controller.signal.aborted) setDiffState({ key: diffKey, diff });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setDiffState({ key: diffKey, error });
    });
    return () => controller.abort();
  }, [point.file, canDiff, diffQuery, diffKey, diff, diffMode, statusMap]);

  useEffect(() => {
    if (!diff || !historical || !canDiff) return;
    const controller = new AbortController();
    void api<{ files: Record<string, GitStatus> }>(`diff-files?${diffParams}`, { signal: controller.signal })
      .then(({ files }) => {
        if (!controller.signal.aborted) setDiffFiles({ key: diffFilesKey, files });
      }).catch((error: Error) => {
        if (!controller.signal.aborted) setDiffFiles({ key: diffFilesKey, error });
      });
    return () => controller.abort();
  }, [diff, historical, canDiff, diffFilesKey]);

  useEffect(() => {
    if (!diff || diffMode !== 'commit' || !statusMap || Object.hasOwn(statusMap, point.file)) return;
    const first = Object.keys(statusMap).sort()[0] ?? '';
    if (first !== point.file) navigate(first, 1, { replace: true });
  }, [diff, diffMode, statusMap, point.file]);

  useEffect(() => {
    setHoverStep(undefined);
    setCodePoint(undefined);
  }, [point.file, diff, diffKey, entry?.id]);
  useEffect(() => {
    if (!right || tab !== 'Symbol' || !relationsQuery || diff) return;
    const controller = new AbortController();
    void api<SymbolRelations>(`symbols/relations?${relationsQuery}`, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setRelationsState({ key: relationsKey, data });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setRelationsState({ key: relationsKey, error });
    });
    return () => controller.abort();
  }, [right, tab, relationsKey, relationsQuery, diff]);

  useEffect(() => {
    if (!document || diff || codeStart > document.lineCount || codeEnd > document.lineCount || visibleEntry?.slice) return;
    const controller = new AbortController();
    void api<SliceResponse>('context/slice', {
      method: 'POST', signal: controller.signal, body: { path: point.file, startLine: codeStart, endLine: codeEnd },
    }).then((slice) => {
      if (!controller.signal.aborted) setLocalSlice({ key: sliceKey, slice });
    }).catch(() => {});
    return () => controller.abort();
  }, [document, diff, point.file, codeStart, codeEnd, sliceKey, visibleEntry?.slice]);

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (workspaceOpen) return;
      const key = event.key.toLowerCase();
      if (!event.defaultPrevented && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        (key === 'arrowleft' || key === 'arrowright')) {
        event.preventDefault();
        history.go(key === 'arrowleft' ? -1 : 1);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'k') {
        event.preventDefault();
        setOverlay((previous) => previous === 'jump' ? undefined : 'jump');
        return;
      }
      if (overlay || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented ||
        (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]'))) return;
      if (key === 'z') setClean((previous) => !previous);
      else if (key === '[') setLeft((previous) => !previous);
      else if (key === ']') setRight((previous) => !previous);
    }
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [overlay, workspaceOpen]);

  function switchTab(next: InspectorTab) {
    setTab(next);
    setRight(true);
    if (next !== 'Explain') { setHoverStep(undefined); setActiveStep(undefined); }
  }

  function openSymbol(next: AstSymbol) {
    navigate(point.file, next.startLine, { symbol: symbolKey(point.file, next) });
    switchTab('Symbol');
  }

  function openGuideItem(item: SidecarGroupItem) {
    const file = repo?.files.find(({ relPath }) => samePath(relPath, item.file))?.relPath ?? item.file;
    navigate(file, item.startLine ?? 1, { diff: false });
    setGuideItem({ ...item, file });
    if (editorView === 'Graph') showEditor('Code');
    switchTab('Symbol');
  }

  function showEditor(next: EditorView) {
    setEditorView(next);
  }

  function openCommit(hash: string) {
    navigate(point.file, 1, { diff: true, diffMode: 'commit', commit: hash });
    if (editorView === 'Graph') showEditor('Code');
  }

  function openDefinition(target: Pick<SymbolMatch, 'filePath' | 'name' | 'startLine'>) {
    navigate(target.filePath, target.startLine, { diff: false });
    setSymbolHint(target.name);
    switchTab('Symbol');
  }

  function openGraphNode(node: EgoGraphNode) {
    openDefinition({ filePath: node.filePath, name: node.label, startLine: node.line });
    setGraphAnchor(graphFocus);
    if (editorView === 'Graph') showEditor('Split');
  }

  function expandGraph(node: EgoGraphNode, direction: 'upstream' | 'downstream', nextSkip?: number) {
    if (node.role === 'focus') {
      const offset = direction === 'upstream' ? 'skipUp' : 'skipDown';
      if (nextSkip !== undefined) setGraphAnchor({ ...graphFocus, [offset]: nextSkip });
    } else if (graphFocus.depth === 1) setGraphAnchor({ ...graphFocus, depth: 2 });
    else setGraphAnchor({ filePath: node.filePath, name: graphKind === 'files' ? undefined : node.label, line: node.line, depth: 2 });
  }

  function explainTarget(target: CodeTarget) {
    const options = { path: point.file, granularity, tier, includeConventions, locale };
    const input: ExplainRequest = target.diffRows
      ? { ...options, mode: 'diff', diffRows: target.diffRows }
      : { ...options, mode: 'code', startLine: target.startLine, endLine: target.endLine };
    if (input.mode === 'diff') explanationScopes.current.set(input, { diffMode, base, commit, ignoreWhitespace, scope: diffScope });
    setHoverStep(undefined);
    setActiveStep(undefined);
    switchTab('Explain');
    explanation.start(input);
  }

  function retry(entry: Explanation, options: Partial<ExplainRequest> = {}) {
    const input = { ...entry.input, ...options, locale };
    const scope = explanationScopes.current.get(entry.input);
    if (scope) explanationScopes.current.set(input, scope);
    explanation.start(input, true);
  }

  function recall(entry: Explanation) {
    const input = entry.input;
    const row = input.diffRows?.[0];
    const scope = explanationScopes.current.get(input);
    const view = scope ? { diffMode: scope.diffMode, base: scope.base, commit: scope.commit, ignoreWhitespace: scope.ignoreWhitespace } : {};
    navigate(input.path, input.startLine ?? row?.newLine ?? row?.oldLine ?? 1, { ...view, rowId: row?.id, diff: input.mode === 'diff' });
    explanation.select(entry.id);
  }

  function stepClick(target: Highlight) {
    if (!visibleEntry) return;
    const { input } = visibleEntry;
    const scope = explanationScopes.current.get(input);
    const view = scope ? { diffMode: scope.diffMode, base: scope.base, commit: scope.commit, ignoreWhitespace: scope.ignoreWhitespace } : {};
    setActiveStep({ input, target });
    const rowId = target.diffRowIds?.[0];
    navigate(input.path, target.startLine, { ...view, rowId, diff: input.mode === 'diff' });
    if (editorView === 'Graph') showEditor('Split');
  }

  function startNote(target: Highlight, symbolName?: string, rows?: CodeTarget['diffRows']) {
    if (!document?.lineCount) { notify(t('sourceUnavailable')); return; }
    const after = rows?.flatMap((row) => row.newLine === null ? [] : [row.newLine]);
    if (after && !after.length) { notify(t('deletedAnchor')); return; }
    if (modeForCanvas !== 'working' && rows?.some(({ newLine, text }) => newLine !== null && lines[newLine - 1] !== text)) {
      notify(t('diskMismatch'));
      return;
    }
    const startLine = Math.min(after?.[0] ?? target.startLine, document.lineCount);
    const endLine = Math.min(after?.at(-1) ?? target.endLine, document.lineCount);
    setDraft({
      filePath: point.file, startLine, endLine, symbolName,
      snippet: lines.slice(startLine - 1, endLine).join('\n'), contextHash: document.contentHash,
    });
    switchTab('Notes');
  }

  const commitHash = diff && diffMode === 'commit' && /^[a-f0-9]{40,64}$/.test(commit) ? commit : repo?.git.headHash ?? '';
  const headTag = tags.find((tag) => tag.targetType === 'commit' && tag.targetKey === repo?.git.headHash);
  const fileTag = tags.find((tag) => tag.targetType === 'file' && tag.targetKey === point.file);
  const commitTag = tags.find((tag) => tag.targetType === 'commit' && tag.targetKey === commitHash);
  const activeSymbolKey = symbol ? symbolKey(point.file, symbol) : '';
  const symbolTag = tags.find((tag) => tag.targetType === 'symbol' && tag.targetKey === activeSymbolKey) ??
    tags.find((tag) => tag.targetType === 'symbol' && tag.targetKey === `${point.file}::${symbol?.name}`);
  const occurrences = clicked ? ast?.identifiers[clicked.name] : undefined;
  const counts = occurrences?.reduce((result, { role }) => {
    result[role]++;
    return result;
  }, { decl: 0, write: 0, read: 0 });
  const activeOptions = visibleEntry?.input;
  const activeTier = activeOptions?.tier ?? tier;
  const activeConventions = (activeOptions ? activeOptions.includeConventions : includeConventions) ?? activeTier === 'deep';
  const contextDiffRows = current?.mode === 'diff' ? current.diffRows : diff ? selection?.diffRows : undefined;
  const contextPath = current?.path ?? point.file;
  const readyContext = useMemo(() => contextDiffRows ? diffContext(contextPath, contextDiffRows, t) : readSlice?.context.formattedText,
    [contextPath, contextDiffRows, readSlice, t]);
  const rawContext = useMemo(() => readyContext ?? (!diff && codeStart <= lines.length
    ? `# ${point.file}\n\n${lines.slice(codeStart - 1, codeEnd).join('\n')}` : undefined),
  [readyContext, diff, point.file, lines, codeStart, codeEnd]);
  const provisional: SelectionSkeleton | undefined = contextDiffRows
    ? {
      path: current?.path ?? point.file, startLine: point.line, endLine: point.line, lineCount: contextDiffRows.length, calls: [], assignments: [], statements: [],
      diffStats: {
        added: contextDiffRows.filter(({ kind }) => kind === 'add').length,
        deleted: contextDiffRows.filter(({ kind }) => kind === 'del').length,
        context: contextDiffRows.filter(({ kind }) => kind === 'context').length,
      },
    } : readSlice?.skeleton ?? (rawContext && !diff ? {
      path: point.file, startLine: codeStart, endLine: codeEnd, lineCount: codeEnd - codeStart + 1, calls: [], assignments: [], statements: [],
      enclosingSignature: enclosingSymbol(flatSymbols, codeStart, codeEnd)?.signature,
    } : undefined);
  const overlayTag = overlay === 'file' || overlay === 'commit' || overlay === 'symbol' ? overlay : undefined;
  const tagTargets = {
    file: { tag: fileTag, targetKey: point.file, contentHash: document?.contentHash },
    commit: { tag: commitTag, targetKey: commitHash, contentHash: commitHash },
    symbol: { tag: symbolTag, targetKey: symbolTag?.targetKey ?? activeSymbolKey, contentHash: symbol?.bodyHash },
  };

  const hunkCount = loadedDiff?.diff?.hunks.length;
  const canvasError = repoError ?? (diff ? loadedDiff?.error ?? loadedDiffFiles?.error : loadedFile?.error);
  const commitWaiting = diff && diffMode === 'commit' && canDiff && !loadedDiffFiles;
  const fileDiffWaiting = diff && canDiff && !loadedDiff && (diffMode !== 'commit' || !!statusMap && Object.hasOwn(statusMap, point.file));
  const sidebar = left && <Sidebar files={files} statuses={diff ? statusMap : undefined} tags={tags} activeFile={point.file}
        symbols={symbols} activeSymbol={symbol} onFile={(file) => navigate(file)} onSymbol={openSymbol}
        git={repo?.git} revision={revision} selectedCommit={diff && diffMode === 'commit' ? commit : undefined} onCommit={openCommit}
        sidecar={sidecar} onSidecar={() => setOverlay('sidecar')} onGuideItem={openGuideItem}
        sinceExport={sinceExport} onSinceExport={canFilter ? () => setSinceExport(!sinceExport) : undefined} />;
  const inspector = right && <Inspector tab={tab} onTab={switchTab} symbol={symbol} symbolTag={symbolTag} onSymbolTag={() => setOverlay('symbol')}
        identifier={clicked?.name} occurrences={occurrences} relations={diff ? undefined : loadedRelations?.data}
        relationsError={loadedRelations?.error ? requestErrorText(loadedRelations.error, locale) : undefined}
        relationsLoading={!!relationsQuery && !diff && !loadedRelations}
        onDefinition={(target) => { openDefinition(target); if (editorView === 'Graph') showEditor('Split'); }}
        onOccurrence={(line) => {
          navigate(point.file, line);
          if (clicked) setIdentifier({ ...clicked, line });
          if (editorView === 'Graph') showEditor('Split');
        }}
        sidecarNotes={sidecarNotes} hasConventions={!!conventions?.sources.length} includeConventions={activeConventions}
        runningCheckers={runningCheckers} onRunCheckers={settings?.checkers.some(({ enabled, allowed }) => enabled && allowed)
          ? () => void runCheckers() : undefined}
        diagnostics={diagnostics} onDiagnostic={(line) => {
          navigate(point.file, line, { diff: false });
          if (editorView === 'Graph') showEditor('Split');
        }}
        ide={repo && point.file && document ? ideUrl(settings?.ideProtocol ?? 'vscode', repo.root, point.file, symbol?.startLine ?? point.line) : undefined}
        file={point.file} line={point.line} skeleton={provisional} context={rawContext} readyContext={readyContext}
        explanations={explanation.items} explanation={visibleEntry} pinned={explanation.pinned}
        onPin={() => explanation.setPinned(!explanation.pinned)} onRecall={recall}
        granularity={activeOptions?.granularity ?? granularity} tier={activeTier} onRerun={(options) => {
          if (options.granularity) setGranularity(options.granularity);
          if (options.tier && options.tier !== activeTier) {
            setTier(options.tier);
            setIncludeConventions(undefined);
            options = { ...options, includeConventions: undefined };
          }
          if (options.includeConventions !== undefined) setIncludeConventions(options.includeConventions);
          if (visibleEntry && (options.granularity !== undefined && options.granularity !== activeOptions?.granularity ||
            options.tier !== undefined && options.tier !== activeTier ||
            options.includeConventions !== undefined && options.includeConventions !== activeConventions)) retry(visibleEntry, options);
        }}
        codePoint={entryOnCanvas ? codePoint : undefined} activePoint={entryOnCanvas ? point : undefined}
        onStepHover={setHoverStep} onStepClick={stepClick}
        onSettings={() => setOverlay('settings')} onProvider={async (patch, entry) => {
          setSettings(await api<SettingsView>('settings', { method: 'PATCH', body: patch }));
          if (patch.localOnly) setOverlay('settings');
          else retry(entry, { approvedBaseUrl: patch.cloudApprovedUrl });
        }}
        notes={notes} draft={draft} onDraft={() => startNote({ startLine: point.line, endLine: point.line })}
        onCancelDraft={() => setDraft(undefined)} onNotesChange={refreshNotes}
        onExport={async () => {
          await api('snapshot/commit', { method: 'POST', body: { path: workspace.root } });
          await refreshSnapshot();
        }} onNoteJump={(note) => navigate(note.filePath, note.startLine, { diff: false })}
        onSymbolNote={() => symbol && startNote({ startLine: symbol.startLine, endLine: symbol.endLine }, symbol.name)}
        notify={notify} />;

  return <div className="app">
    <TopBar repo={repo} workspaceName={workspace.name} onWorkspace={onWorkspace}
      diff={diff} diffMode={diffMode} ignoreWhitespace={ignoreWhitespace} base={base} branches={branches} commit={commit}
      onBase={(base) => updateView({ base })}
      clean={clean} theme={theme} left={left} right={right} changed={changed} noteCount={notes.length}
      headTag={headTag} commitTag={commitTag} fileTag={fileTag} canTagCommit={!!commitHash} canTagFile={!!document || !!fileTag}
      symbolTag={symbolTag} canTagSymbol={!!symbol}
      onDiff={(diff) => updateView({ diff })}
      onDiffMode={(diffMode) => updateView({ diffMode, ...(diffMode === 'branch' && { base }) })}
      onWhitespace={(ignoreWhitespace) => updateView({ ignoreWhitespace })} onTheme={onTheme}
      onLocale={(next) => { onLocale(next); setMessage(''); }}
      bracketColors={bracketColors} indentGuides={indentGuides} onBracketColors={setBracketColors} onIndentGuides={setIndentGuides}
      onClean={() => setClean(!clean)} onLeft={() => setLeft(!left)} onRight={() => setRight(!right)}
      onPalette={() => setOverlay('jump')} onSettings={() => setOverlay('settings')} onTag={setOverlay}
      onSidecar={() => setOverlay('sidecar')}
      onNotes={() => switchTab('Notes')} onReload={reload} />
    <Workspace sidebar={sidebar} inspector={inspector}>
      <main className="editor">
        <header className="editor-header">
          {point.file ? <div className="breadcrumbs" title={point.file}>{point.file.split('/').map((part, index, parts) =>
            <span key={index} className={index === parts.length - 1 ? 'filename' : ''}>{part}</span>)}</div>
            : <span className="muted">{t('repository')}</span>}
          {!clean && fileTag && <TagPill tag={fileTag} />}
          {diff && <span className="editor-mode">{t(diffMode)}{diffMode === 'commit' && commit && ` ${commit.slice(0, 7)}`}</span>}
          {!clean && diff && loadedDiff?.diff?.semanticRiskTags.map((tag) => <span className="tag-pill" key={tag}>{Object.hasOwn(riskLabels, tag) ? t(riskLabels[tag as keyof typeof riskLabels]) : tag}</span>)}
          {!clean && !diff && <div className="segmented lod-switch" aria-label={t('detail')}>
            {lodModes.map((id) => <button key={id} aria-pressed={lod === id}
              onClick={() => setLod(id)}>{t(id)}</button>)}
          </div>}
          {diff && editorView !== 'Graph' && <div className="segmented diff-layout-switch" aria-label={t('diffLayout')}>
            <button aria-pressed={!sideBySide} onClick={() => setSideBySide(false)}>{t('inline')}</button>
            <button aria-pressed={sideBySide} onClick={() => setSideBySide(true)}>{t('sideBySide')}</button>
          </div>}
          <div className="segmented editor-switch" aria-label={t('editorView')}>
            {(['Code', 'Graph', 'Split'] as const).map((view) => <button key={view} aria-pressed={editorView === view}
              onClick={() => showEditor(view)}>{t(editorLabels[view])}</button>)}
          </div>
        </header>
        <EditorPanes split={editorView === 'Split'}
          code={editorView !== 'Graph' && <CodeView key={`${diff ? diffKey : fileKey}:${diff}:${diff && sideBySide}`} document={document} ast={ast} diff={loadedDiff?.diff}
          diffMode={diff} theme={resolvedTheme} lod={lod} clean={clean} activeLine={point.line} activeRowId={point.rowId} jump={jump}
          sideBySide={diff && sideBySide} bracketColors={bracketColors} indentGuides={indentGuides}
          diagnostics={diagnostics} onDefinition={openDefinition}
          highlight={entryOnCanvas ? hoverStep ?? (activeStep?.input === entry?.input ? activeStep?.target : undefined) : undefined}
          onHover={(line, rowId) => setCodePoint(line === undefined ? undefined : { line, rowId })}
          onActivate={(line, rowId) => {
            setActiveStep(undefined);
            navigate(point.file, line, { rowId, scroll: false });
          }}
          onJump={(line, rowId, smooth) => navigate(point.file, line, { rowId, smooth })} onExplain={explainTarget}
          onIdentifier={(target) => {
            setIdentifier(target ? { ...target, key: fileKey } : undefined);
            if (target) switchTab('Symbol');
          }}
          onSelection={(target) => setSelected(target ? { key: diff ? diffKey : fileKey, target } : undefined)}
          onNote={(target) => startNote(target, undefined, target.diffRows)}
          loading={commitWaiting || !!point.file && (diff ? fileDiffWaiting : !loadedFile)}
          error={canvasError ? requestErrorText(canvasError, locale) : diff && !canDiff ? t(diffMode === 'commit' ? 'chooseCommit' : 'chooseBase') : undefined}
          notify={notify} overlay={!!overlay || workspaceOpen} />}
          graph={editorView !== 'Code' && <Suspense fallback={<div className="pane-empty" role="status">{t('loadGraph')}</div>}>
          <GraphView revision={indexedRevision} kind={graphKind} query={graphQuery}
          split={editorView === 'Split'} onOpen={openGraphNode} onExpand={expandGraph}
          onKind={(kind) => { setGraphKind(kind); setGraphAnchor(undefined); }} />
        </Suspense>} />
        <footer className="status-bar">
          <span>{diff ? hunkCount ? t(hunkCount === 1 ? 'hunk' : 'hunks', hunkCount) : t('diff')
            : document?.language === 'plain' ? t('plainText') : document?.language}</span>
          {counts && <span className="syntactic-status">{t('syntactic', counts.decl, counts.write, t(counts.write === 1 ? 'write' : 'writes'), counts.read, t(counts.read === 1 ? 'read' : 'reads'))}</span>}
          <span>{point.file && t('lineNumber', point.line)}</span>
        </footer>
      </main>
    </Workspace>
    {overlay === 'jump' && <CommandPalette files={repo?.files ?? []} symbols={symbols} onClose={() => setOverlay(undefined)}
      onFile={(file) => navigate(file, 1, { diff: false })} onSymbol={openSymbol} />}
    {overlay === 'settings' && <SettingsModal settings={settings} onClose={() => setOverlay(undefined)} onSave={setSettings} />}
    {overlay === 'sidecar' && <SidecarModal view={sidecarView} onClose={() => setOverlay(undefined)} onChange={setSidecarView} notify={notify} />}
    {overlayTag && <TagEditor type={overlayTag} {...tagTargets[overlayTag]} symbolName={symbol?.name}
      onClose={() => setOverlay(undefined)} onChange={async () => setTags(await api<OptionalTag[]>('tags'))} />}
    {message && <div className="toast" role="status">{message}</div>}
  </div>;
}

function TagEditor({ type, tag, targetKey, contentHash, symbolName, onClose, onChange }: {
  type: OptionalTag['targetType']; tag?: OptionalTag; targetKey: string; contentHash?: string; symbolName?: string;
  onClose: () => void; onChange: () => Promise<void>;
}) {
  const { locale, t } = useLocale();
  const [label, setLabel] = useState(tag?.label ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [remove, setRemove] = useState(false);
  async function save(deleting: boolean) {
    setBusy(true);
    setError('');
    try {
      if (deleting) await api(`tags?${new URLSearchParams({ targetType: type, targetKey })}`, { method: 'DELETE' });
      else await api('tags', { method: 'PUT', body: { targetType: type, targetKey, label, contentHash } });
      await onChange();
      onClose();
    } catch (failure) { setError(requestErrorText(failure, locale)); }
    finally { setBusy(false); }
  }
  return <Modal title={t(type === 'file' ? 'tagFile' : type === 'symbol' ? 'tagSymbol' : 'tagCommit')} onClose={onClose}>
    <form className="modal-form" onSubmit={(event) => { event.preventDefault(); void save(remove); }}>
      <code className="truncate muted" title={targetKey}>{type === 'commit' ? targetKey.slice(0, 12) : symbolName && type === 'symbol' ? symbolName : targetKey}</code>
      {remove ? <p>{t('removeTag')}</p> : <label>{t('label')}<input autoFocus value={label} required onChange={(event) => setLabel(event.target.value)} /></label>}
      {error && <p role="alert" className="error-text">{error}</p>}
      <div className="modal-actions">
        {tag && !remove && <button type="button" className="tag-remove" onClick={() => setRemove(true)}>{t('remove')}</button>}
        <button type="button" onClick={remove ? () => setRemove(false) : onClose}>{t('cancel')}</button>
        <button className="primary" disabled={busy || (!remove && (!label.trim() || !contentHash))}>{t(remove ? 'confirmRemove' : 'save')}</button>
      </div>
    </form>
  </Modal>;
}
