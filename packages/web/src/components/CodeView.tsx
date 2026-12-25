import { diagnosticText, useLocale } from '../i18n';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight, ChevronUp, Search, X } from 'lucide-react';
import { sourceLines } from '@codescope/shared';
import type { Diagnostic, FileAst, FileDiff, LodMode, NormalizedDocument, SymbolMatch, SyntacticOccurrence } from '@codescope/shared';
import { api, requestErrorText } from '../api';
import { alignDiff, findSpans, identifiers, indentColumns, matchesHighlight, ordered, splitTokens } from '../code-model';
import type { CodeTarget, DiffSide, Highlight, HighlightJob, Selection } from '../code-model';
import { useHighlight } from '../use-highlight';

const rowHeight = 23;
const icon = { size: 14, strokeWidth: 1.6 };
const noLines: string[] = [];

export interface Jump { line: number; id: number; rowId?: string; smooth?: boolean }
interface CanvasRow { start: number; end: number; old?: number; new?: number }
interface Peek { line: number; name: string; matches?: SymbolMatch[]; active: number; error?: Error }

interface Props {
  document?: NormalizedDocument;
  ast?: FileAst;
  diff?: FileDiff;
  diffMode: boolean;
  sideBySide: boolean;
  bracketColors: boolean;
  indentGuides: boolean;
  diagnostics?: Diagnostic[];
  onDefinition: (match: SymbolMatch) => void;
  theme: HighlightJob['theme'];
  lod: LodMode;
  clean: boolean;
  activeLine: number;
  activeRowId?: string;
  jump: Jump;
  highlight?: Highlight;
  onHover: (line?: number, rowId?: string) => void;
  onActivate: (line: number, rowId?: string) => void;
  onJump: (line: number, rowId?: string, smooth?: boolean) => void;
  onIdentifier: (target?: { name: string; line: number }) => void;
  onExplain: (target: CodeTarget) => void;
  onSelection: (target?: CodeTarget) => void;
  onNote: (target: CodeTarget) => void;
  notify: (text: string) => void;
  loading: boolean;
  error?: string;
  overlay: boolean;
}

function columnAt(element: HTMLElement | null, x: number, y: number, length: number) {
  if (!element || !length) return 0;
  const rect = element.getBoundingClientRect();
  if (x <= rect.left) return 0;
  if (x >= rect.right) return length;
  const insideY = Math.max(rect.top + 1, Math.min(y, rect.bottom - 1));
  const position = document.caretPositionFromPoint?.(x, insideY);
  const caret = position ? undefined : document.caretRangeFromPoint?.(x, insideY);
  const node = position?.offsetNode ?? caret?.startContainer;
  const offset = position?.offset ?? caret?.startOffset;
  if (!node || offset === undefined || !element.contains(node)) return length;
  const range = document.createRange();
  range.selectNodeContents(element);
  range.setEnd(node, offset);
  return Math.min(length, range.toString().length);
}

export function CodeView(props: Props) {
  const { locale, t } = useLocale();
  const { ast, diffMode, diff, clean, highlight, activeLine, jump, sideBySide } = props;
  const source = useMemo(() => props.document ? sourceLines(props.document.content) : noLines, [props.document]);
  const diffRows = useMemo(() => diffMode ? diff?.hunks.flatMap(({ rows }) => rows) ?? [] : [], [diff, diffMode]);
  const hunkStarts = useMemo(() => new Map(diff?.hunks.flatMap((hunk) => hunk.rows[0]
    ? [[hunk.rows[0].id, `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`]] as const : [])), [diff]);
  const hunkTargets = useMemo(() => diff?.hunks.flatMap<{ line: number; rowId?: string }>(({ rows, newStart }) => {
    const firstChange = rows.find(({ kind }) => kind !== 'context');
    if (!firstChange) return [];
    if (diffMode) return [{ line: (firstChange.newLine ?? firstChange.oldLine)!, rowId: firstChange.id }];
    const index = rows.indexOf(firstChange);
    const anchor = rows.slice(index).find(({ newLine }) => newLine !== null) ??
      rows.slice(0, index).findLast(({ newLine }) => newLine !== null);
    return source.length ? [{ line: Math.min(source.length, Math.max(1, anchor?.newLine ?? newStart)) }] : [];
  }) ?? [], [diff, diffMode, source.length]);
  const raw = useMemo(() => diffMode ? diffRows.map(({ text }) => text) : source, [diffMode, diffRows, source]);
  const tokens = useHighlight(diffMode ? noLines : source, props.document?.language ?? 'plain', props.theme, jump.line);
  const [foldOverrides, setFoldOverrides] = useState<Map<number, boolean>>(() => new Map());
  const foldStarts = useMemo(() => {
    const folds = new Map<number, FileAst['folds'][number]>();
    for (const fold of ast?.folds ?? []) if (!folds.has(fold.startLine)) folds.set(fold.startLine, fold);
    return folds;
  }, [ast]);
  const folded = useMemo(() => {
    const lines = new Set<number>();
    for (const [line, fold] of foldStarts) {
      const preset = fold.kind === 'function' && (props.lod === 'skeleton' ||
        props.lod === 'diff' && !!diff?.hunks.length && !diff.hunks.some(({ newStart, newCount }) =>
          newStart <= fold.endLine && newStart + Math.max(1, newCount) - 1 >= line));
      if (foldOverrides.get(line) ?? preset) lines.add(line);
    }
    return lines;
  }, [diff, foldOverrides, foldStarts, props.lod]);
  const rows = useMemo(() => {
    const visible: CanvasRow[] = [];
    if (sideBySide) return alignDiff(diff).map((pair) => {
      const start = pair.old ?? pair.new!;
      return { ...pair, start, end: start };
    });
    for (let line = 1; line <= raw.length;) {
      const fold = !clean && !diffMode && folded.has(line) ? foldStarts.get(line) : undefined;
      const end = Math.min(fold?.endLine ?? line, raw.length);
      visible.push({ start: line, end });
      line = end + 1;
    }
    return visible;
  }, [raw.length, clean, diffMode, folded, foldStarts, sideBySide, diff]);
  const rowAt = useMemo(() => {
    const indices: number[] = [];
    rows.forEach(({ start, end, old, new: added }, index) => {
      if (old !== undefined) indices[old] = index;
      if (added !== undefined) indices[added] = index;
      for (let line = start; line <= end; line++) indices[line] = index;
    });
    return indices;
  }, [rows]);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const handledJump = useRef<number>(null);
  const peekRequest = useRef<AbortController>(null);
  const [peek, setPeek] = useState<Peek>();
  const [tooltip, setTooltip] = useState<{ name: string; x: number; y: number }>();
  const peekIndex = peek ? rowAt[peek.line] : undefined;
  const virtual = useVirtualizer({
    count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => rowHeight,
    overscan: 12, getItemKey: (index) => rows[index]!.start, indexAttribute: 'data-virtual-index',
  });
  const [selection, setSelection] = useState<Selection>();
  const [showActions, setShowActions] = useState(false);
  const [identifier, setIdentifier] = useState('');
  const [syntactic, setSyntactic] = useState('');
  const occurrences = useMemo(() => {
    const byLine = new Map<number, SyntacticOccurrence[]>();
    for (const mark of ast?.identifiers[syntactic] ?? []) {
      if (!byLine.has(mark.line)) byLine.set(mark.line, []);
      byLine.get(mark.line)!.push(mark);
    }
    return byLine;
  }, [ast, syntactic]);
  const [pointer, setPointer] = useState<{ x: number; y: number }>();
  const drag = useRef<{ id: number; current: Selection; x: number; y: number; moved: boolean; frame: number }>(null);
  const lastClick = useRef<{ line: number; side?: DiffSide; x: number; y: number; at: number }>(null);
  const [search, setSearch] = useState<'find' | 'line'>();
  const [query, setQuery] = useState('');
  const [lineInput, setLineInput] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const diagnosticLines = useMemo(() => {
    const byLine = new Map<number, string[]>();
    for (const diagnostic of props.diagnostics ?? []) {
      const { line } = diagnostic;
      const message = diagnosticText(diagnostic, locale);
      if (!byLine.has(line)) byLine.set(line, []);
      byLine.get(line)!.push(message);
    }
    return byLine;
  }, [props.diagnostics, locale]);
  const indentSize = useMemo(() => {
    if (!props.indentGuides || clean) return 0;
    return (source.length ? source : raw).slice(0, 200).reduce((step, text) => {
      const indent = indentColumns(text);
      return indent > 0 && indent <= 8 && text.trim() ? Math.min(step, indent) : step;
    }, 4);
  }, [props.indentGuides, clean, raw, source]);
  const found = useMemo(() => {
    const byLine = new Map<number, ReturnType<typeof findSpans>>();
    const all: { line: number; start: number; end: number }[] = [];
    if (search === 'find' && query) raw.forEach((text, index) => {
      const spans = findSpans(text, query);
      if (spans.length) byLine.set(index + 1, spans);
      spans.forEach((span) => all.push({ ...span, line: index + 1 }));
    });
    return { byLine, all };
  }, [raw, query, search]);
  const activeMatch = found.all[matchIndex];

  function setFold(line: number, closed: boolean) {
    setFoldOverrides((previous) => new Map(previous).set(line, closed));
  }

  function reveal(line: number, align: 'auto' | 'center' = 'auto', smooth = false) {
    const index = rowAt[line];
    if (index === undefined) return;
    const row = rows[index]!;
    if (row.end > row.start && row.start !== line) {
      setFoldOverrides((previous) => {
        const next = new Map(previous);
        for (const start of folded) if (line > start && line <= foldStarts.get(start)!.endLine) next.set(start, false);
        return next;
      });
      if (smooth) return;
    }
    virtual.scrollToIndex(index, { align, behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
  }

  const revealRef = useRef(reveal);
  revealRef.current = reveal;
  useLayoutEffect(() => {
    if (!rows.length || handledJump.current === jump.id) return;
    const requested = handledJump.current === null ? activeLine : jump.line;
    const rowIndex = diffMode && jump.rowId ? diffRows.findIndex((row) => row.id === jump.rowId) : -1;
    const index = rowIndex < 0 && diffMode ? diffRows.findIndex((row) => row.newLine === requested) : rowIndex;
    const line = diffMode
      ? (index >= 0 ? index : diffRows.reduce((best, row, i) =>
        Math.abs((row.newLine ?? row.oldLine)! - requested) <
          Math.abs((diffRows[best]!.newLine ?? diffRows[best]!.oldLine)! - requested) ? i : best, 0)) + 1
      : Math.min(requested, raw.length);
    const row = rows[rowAt[line] ?? 0];
    if (!row || row.start === line || row.end === row.start) handledJump.current = jump.id;
    revealRef.current(line, 'center', jump.smooth);
  }, [activeLine, diffMode, diffRows, jump, raw.length, rowAt, rows]);
  useLayoutEffect(() => {
    if (search) searchInput.current?.select();
  }, [search]);
  useLayoutEffect(() => {
    if (activeMatch) revealRef.current(activeMatch.line, 'center');
    // The active match may unfold a row, which changes the virtual index.
  }, [activeMatch, rowAt]);
  useLayoutEffect(() => {
    const panel = canvas.current?.querySelector('.peek-panel');
    const scroll = scroller.current;
    if (!panel || !scroll) return;
    scroll.scrollTop += Math.max(0, panel.getBoundingClientRect().bottom - scroll.getBoundingClientRect().bottom);
  }, [peek]);
  useEffect(() => () => {
    cancelAnimationFrame(drag.current?.frame ?? 0);
    peekRequest.current?.abort();
  }, []);
  useEffect(() => setFoldOverrides(new Map()), [props.lod]);
  useEffect(() => {
    setSelection(undefined);
    setShowActions(false);
    setIdentifier('');
    setSyntactic('');
  }, [raw]);

  function clearIdentifier() {
    setIdentifier('');
    setSyntactic('');
    props.onIdentifier();
  }

  function closePeek() {
    peekRequest.current?.abort();
    setPeek(undefined);
  }

  function identifierAt(index: number, col: number, side?: DiffSide) {
    const line = diffMode ? diffRows[index - 1]?.newLine : index;
    const text = raw[index - 1] ?? '';
    if (side === 'old' || !line || diffMode && source[line - 1] !== text) return;
    const word = identifiers(text).find(({ start, end }) => col >= start && col <= end);
    if (!word || ast && !(Object.hasOwn(ast.identifiers, word.text) && ast.identifiers[word.text]?.some(({ line: at, startCol }) =>
      at === line && startCol === word.start))) return;
    return word.text;
  }

  function openPeek(name: string, line: number) {
    lastClick.current = null;
    peekRequest.current?.abort();
    const controller = new AbortController();
    peekRequest.current = controller;
    setTooltip(undefined);
    setPeek({ line, name, active: 0 });
    const query = new URLSearchParams({ name, from: props.document!.path });
    void api<SymbolMatch[]>(`symbols/lookup?${query}`, { signal: controller.signal }).then((matches) => {
      if (!controller.signal.aborted) setPeek({ line, name, active: 0, matches });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setPeek({ line, name, active: 0, error });
    });
  }

  function range(value: Selection) {
    const result = ordered(value);
    const end = rows[rowAt[result.end] ?? -1];
    const includeFold = end && !diffMode && (value.mode === 'line' ||
      (result.start < result.end && result.to >= (raw[result.end - 1]?.length ?? 0)));
    if (includeFold) return { ...result, end: end.end, to: raw[end.end - 1]?.length ?? 0 };
    return result;
  }

  function target(value?: Selection): CodeTarget | undefined {
    const bounds = value ? range(value) : { start: activeLine, end: activeLine };
    if (diffMode) {
      const chosen = value ? diffRows.slice(bounds.start - 1, bounds.end)
        .filter((row) => !value.side || (value.side === 'old' ? row.oldLine : row.newLine) !== null)
        : (props.activeRowId ? diffRows.filter(({ id }) => id === props.activeRowId)
          : diffRows.filter((row) => (row.newLine ?? row.oldLine) === activeLine)).slice(0, 1);
      if (!chosen.length) return;
      const numbers = chosen.map((row) => (row.newLine ?? row.oldLine)!);
      return {
        startLine: numbers.reduce((min, line) => Math.min(min, line)),
        endLine: numbers.reduce((max, line) => Math.max(max, line)),
        diffRows: chosen, diffRowIds: chosen.map(({ id }) => id),
      };
    }
    if (bounds.start <= source.length) return { startLine: bounds.start, endLine: bounds.end };
  }

  function selectedText(value: Selection) {
    const bounds = range(value);
    const lines = value.side ? target(value)?.diffRows?.map(({ text }) => text) ?? [] : raw.slice(bounds.start - 1, bounds.end);
    if (value.mode === 'char' && lines.length) {
      lines[lines.length - 1] = lines.at(-1)!.slice(0, bounds.to);
      lines[0] = lines[0]!.slice(bounds.from);
    }
    const hidden = !clean && !diffMode && [...folded].some((start) =>
      start < bounds.end && (foldStarts.get(start)?.endLine ?? 0) > bounds.start);
    return { text: lines.join('\n'), hidden };
  }

  function writeSelection() {
    if (!selection) return;
    const { text, hidden } = selectedText(selection);
    void navigator.clipboard.writeText(text).then(() => props.notify(hidden ? t('copiedFolded') : t('copied')),
      () => props.notify(t('clipboardUnavailable')));
  }

  function copyShortcut(event: ClipboardEvent) {
    if (props.overlay || !selection || !scroller.current?.parentElement?.contains(document.activeElement) ||
      document.activeElement?.matches('input, textarea, select, [contenteditable]') ||
      document.getSelection()?.anchorNode?.parentElement?.closest('.peek-panel')) return;
    const { text, hidden } = selectedText(selection);
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    if (hidden) props.notify(t('copiedFolded'));
  }
  function keyShortcut(event: KeyboardEvent) {
    if (props.overlay || event.defaultPrevented) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === 'f' || key === 'g')) {
      event.preventDefault();
      setSearch(key === 'f' ? 'find' : 'line');
      searchInput.current?.select();
      return;
    }
    if (key === 'escape') {
      if (search) { setSearch(undefined); scroller.current?.focus(); }
      else if (peek) { closePeek(); scroller.current?.focus(); }
      else if (showActions) setShowActions(false);
      else if (selection || identifier || syntactic) {
        setSelection(undefined); clearIdentifier(); props.onSelection();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || event.shiftKey ||
      (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]'))) return;
    if (event.altKey) {
      if ((key !== 'arrowdown' && key !== 'arrowup') || !hunkTargets.length) return;
      event.preventDefault();
      const indices = new Map(diffRows.map(({ id }, index) => [id, index]));
      const activeIndex = indices.get(props.activeRowId ?? '');
      const direction = key === 'arrowdown' ? 1 : -1;
      const inDirection = (target: typeof hunkTargets[number]) => direction * (
        activeIndex !== undefined && target.rowId ? indices.get(target.rowId)! - activeIndex : target.line - activeLine) > 0;
      const next = (direction > 0 ? hunkTargets.find(inDirection) : hunkTargets.findLast(inDirection)) ??
        (direction > 0 ? hunkTargets[0] : hunkTargets.at(-1));
      if (next) props.onJump(next.line, next.rowId, true);
      return;
    }
    if (key === 'e') {
      const selected = target(selection);
      if (selected) props.onExplain(selected);
    } else if (key === 'c' && selection) writeSelection();
  }
  const shortcuts = useRef({ copyShortcut, keyShortcut });
  shortcuts.current = { copyShortcut, keyShortcut };
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => shortcuts.current.copyShortcut(event);
    const keydown = (event: KeyboardEvent) => shortcuts.current.keyShortcut(event);
    window.addEventListener('copy', onCopy);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('copy', onCopy);
      window.removeEventListener('keydown', keydown);
    };
  }, []);

  function point(x: number, y: number, side?: DiffSide) {
    const scroll = scroller.current!;
    const rect = scroll.getBoundingClientRect();
    const visibleY = Math.max(rect.top + 1, Math.min(y, rect.bottom - 1));
    const item = virtual.getVirtualItemForOffset(visibleY - rect.top + scroll.scrollTop);
    const row = item && rows[item.index];
    const line = side ? row?.[side] : row?.start;
    if (line === undefined) return;
    const element = canvas.current?.querySelector<HTMLElement>(`[data-index="${line}"]${side ? `[data-side="${side}"]` : ''} .source-text`) ?? null;
    return { line, col: columnAt(element, x, visibleY, raw[line - 1]?.length ?? 0) };
  }

  function setFocus(x: number, y: number) {
    const state = drag.current;
    if (!state) return;
    const next = point(x, y, state.current.side);
    if (!next) return;
    const { line, col } = next;
    if (state.current.focusLine === line && state.current.focusCol === col) return;
    state.current = { ...state.current, focusLine: line, focusCol: col };
    setSelection(state.current);
  }

  function autoScroll() {
    const state = drag.current;
    const scroll = scroller.current;
    if (!state || !scroll || !state.moved) return;
    const { top, bottom } = scroll.getBoundingClientRect();
    const delta = state.y < top + 20 ? state.y - top - 20 : state.y > bottom - 20 ? state.y - bottom + 20 : 0;
    if (delta) {
      scroll.scrollTop += Math.sign(delta) * Math.min(32, Math.ceil(Math.abs(delta) / 4));
      setFocus(state.x, state.y);
    }
    state.frame = requestAnimationFrame(autoScroll);
  }

  function begin(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !rows.length || !(event.target instanceof Element) || event.target.closest('button, .peek-panel')) return;
    const cell = event.target.closest<HTMLElement>('[data-index]');
    if (!cell) return;
    const side = cell.dataset.side as DiffSide | undefined;
    const position = point(event.clientX, event.clientY, side);
    if (!position) return;
    event.preventDefault();
    scroller.current!.focus({ preventScroll: true });
    const { line, col } = position;
    if (props.document && (event.ctrlKey || event.metaKey) && event.target.closest('.source-text')) {
      const name = identifierAt(line, col, side);
      if (name) { openPeek(name, line); return; }
    }
    setTooltip(undefined);
    const mode = event.target.closest('.gutter') ? 'line' : 'char';
    const extending = event.shiftKey && selection && selection.side === side;
    const current: Selection = {
      anchorLine: extending ? selection.anchorLine : line, anchorCol: extending ? selection.anchorCol : col,
      focusLine: line, focusCol: col, mode, side,
    };
    drag.current = { id: event.pointerId, current, x: event.clientX, y: event.clientY, moved: !!extending, frame: 0 };
    event.currentTarget.setPointerCapture(event.pointerId);
    setSelection(current);
    setShowActions(false);
    clearIdentifier();
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state) {
      const text = event.target instanceof Element && event.target.closest<HTMLElement>('.source-text');
      const x = event.clientX;
      const y = event.clientY;
      const side = text ? text.closest<HTMLElement>('[data-side]')?.dataset.side as DiffSide | undefined : undefined;
      const position = text ? point(x, y, side) : undefined;
      const name = position && identifierAt(position.line, position.col, side);
      setTooltip((previous) => previous?.name === name ? previous : name ? { name, x, y } : undefined);
      return;
    }
    if (state.id !== event.pointerId) return;
    if (!state.moved && Math.hypot(event.clientX - state.x, event.clientY - state.y) < 3) return;
    state.moved = true;
    state.x = event.clientX;
    state.y = event.clientY;
    setFocus(state.x, state.y);
    if (!state.frame) state.frame = requestAnimationFrame(autoScroll);
  }

  function finish(event: ReactPointerEvent<HTMLDivElement>) {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    cancelAnimationFrame(state.frame);
    drag.current = null;
    if (event.type !== 'pointerup') return;
    const value = state.current;
    const bounds = range(value);
    const diffRow = diffRows[value.focusLine - 1];
    const actualLine = diffRow ? (diffRow.newLine ?? diffRow.oldLine)! : value.focusLine;
    props.onActivate(actualLine, diffRow?.id);
    const selected = target(value);
    const previous = lastClick.current;
    lastClick.current = null;
    if (!state.moved && value.mode === 'char') {
      const word = identifiers(raw[value.focusLine - 1] ?? '').find(({ start, end }) =>
        value.focusCol >= start && value.focusCol <= end);
      if (word && previous?.line === value.focusLine && previous.side === value.side &&
        event.timeStamp - previous.at < 500 && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) < 5) {
        const selectedWord = { ...value, anchorCol: word.start, focusCol: word.end };
        setSelection(selectedWord);
        props.onSelection(target(selectedWord));
        return;
      }
      if (word) lastClick.current = { line: value.focusLine, side: value.side, x: event.clientX, y: event.clientY, at: event.timeStamp };
      const name = word?.text;
      if (!diffMode && name && ast && Object.hasOwn(ast.identifiers, name) && ast.identifiers[name]?.some(({ line, startCol }) =>
        line === value.focusLine && startCol === word.start)) {
        setSyntactic(name);
        props.onIdentifier({ name, line: actualLine });
      } else setIdentifier(name ?? '');
      setSelection(undefined);
      props.onSelection();
      return;
    }
    const segment = raw[bounds.start - 1]?.slice(bounds.from, bounds.to) ?? '';
    const word = identifiers(raw[bounds.start - 1] ?? '').some(({ start, end }) => bounds.from >= start && bounds.to <= end);
    const actionable = value.mode === 'line' || bounds.start !== bounds.end || !!segment && !word;
    setShowActions(actionable);
    setPointer({ x: event.clientX, y: event.clientY });
    props.onSelection(selected);
  }

  function cycleMatch(delta: number) {
    if (found.all.length) setMatchIndex((index) => (index + delta + found.all.length) % found.all.length);
  }

  const selected = selection && range(selection);
  const actionTarget = selection && target(selection);
  const focusRow = selection && rowAt[selection.focusLine];
  const actionY = (virtual.getVirtualItems().find(({ index }) => index === focusRow)?.start ?? -rowHeight * 2) - scrollTop;
  const viewport = scroller.current?.getBoundingClientRect();
  const empty = props.loading ? t('loading') : props.error ?? (diffMode ? t('noChanges') :
    props.document?.isBinary ? t('binaryFile') : props.document?.tooLarge ? t('fileTooLarge') : props.document ? t('emptyFile') : t('selectFile'));
  const peekMatch = peek?.matches?.[peek.active];

  function renderRow(start?: number, end?: number, side?: DiffSide) {
    if (start === undefined) return <div className="diff-cell diff-empty" aria-hidden="true" />;
    const last = end ?? start;
    const text = raw[start - 1] ?? '';
    const diffRow = diffRows[start - 1];
    const hunk = diffRow && hunkStarts.get(diffRow.id);
    const line = diffRow ? (side === 'old' ? diffRow.oldLine : diffRow.newLine ?? diffRow.oldLine)! : start;
    const current = !!selected && selection?.side === side && selected.start <= last && selected.end >= start;
    const fold = !clean && !diffMode ? foldStarts.get(start) : undefined;
    const sourceLine = !diffRow ? start : side === 'old' ? null : diffRow.newLine;
    const onDisk = sourceLine !== null && source[sourceLine - 1] === text;
    const diagnostics = !clean && onDisk ? diagnosticLines.get(sourceLine) : undefined;
    const selectionSpan = current && selection?.mode === 'char' && selected ? [{
      start: start === selected.start ? selected.from : 0, end: start === selected.end ? selected.to : text.length,
    }] : [];
    const parts = splitTokens(tokens?.[start - 1] ?? [{ content: text }], [
      { spans: identifier ? identifiers(text).filter((word) => word.text === identifier) : [], className: 'identifier-match' },
      ...(occurrences.get(start) ?? []).map(({ startCol, endCol, role }) => ({
        spans: [{ start: startCol, end: endCol }], className: `syntactic-${role}`,
      })),
      { spans: found.byLine.get(start) ?? [], className: 'find-match' },
      { spans: activeMatch?.line === start ? [activeMatch] : [], className: 'find-current' },
      ...(!clean && props.bracketColors && onDisk ? (ast?.brackets?.[sourceLine] ?? []).map(([column, level]) => ({
        spans: [{ start: column, end: column + 1 }], className: `bracket-level-${level}`,
      })) : []),
      { spans: selectionSpan, className: 'selected-text' },
    ]);
    const indent = indentSize ? indentColumns(text) : 0;
    return <div data-index={start} data-row-id={diffRow?.id} data-side={side}
      className={['code-row', side && 'diff-cell', diffRow?.kind, line === activeLine && !diffRow && 'active-line',
        diffRow && diffRow.id === props.activeRowId && 'active-diff-row', current && selection?.mode === 'line' && 'selected-line',
        matchesHighlight(highlight, line, diffRow?.id) && 'linked-line'].filter(Boolean).join(' ')}
      onPointerEnter={() => { if (!drag.current) props.onHover(line, diffRow?.id); }}>
      <span className="gutter select-none" title={diffRow && (hunk ? `${hunk} · ${diffRow.id}` : diffRow.id)}>
        {diffRow && !side ? <><span>{diffRow.oldLine}</span><span>{diffRow.newLine}</span><span>{diffRow.kind === 'del' ? '−' : diffRow.kind === 'add' ? '+' : ' '}</span></> : <span>{line}</span>}
        {diagnostics && <i className="diagnostic-dot" title={diagnostics.join('\n')} aria-label={diagnostics.join(', ')} />}
      </span>
      {!clean && !diffMode && <span className="fold-slot select-none">{fold && <button type="button" className="fold-button"
        aria-label={last > start ? t('expandBlock') : t('collapseBlock')} title={`${t(fold.endLine === fold.startLine ? 'oneLine' : 'lineCount', fold.endLine - fold.startLine + 1)}${fold.paramCount ? ` · ${t('params', fold.paramCount)}` : ''}`}
        onClick={() => setFold(start, last === start)}>{last > start ? <ChevronRight {...icon} /> : <ChevronDown {...icon} />}</button>}</span>}
      <span className="source-text" style={indent ? { '--indent-size': `${indentSize}ch`, '--indent-width': `${indent}ch` } as CSSProperties : undefined}>
        {indent > 0 && <i className="indent-guides" aria-hidden="true" />}
        {parts.map(({ content, color, fontStyle = 0, className }, index) =>
          <span key={index} className={className} style={{ color, fontStyle: fontStyle > 0 && (fontStyle & 1) ? 'italic' : undefined,
            fontWeight: fontStyle > 0 && (fontStyle & 2) ? 700 : undefined,
            textDecoration: fontStyle > 0 ? [fontStyle & 4 ? 'underline' : '', fontStyle & 8 ? 'line-through' : ''].join(' ').trim() : undefined }}>{content}</span>)}
      </span>
      {fold && last > start && <button type="button" className="fold-chip select-none" onClick={() => setFold(start, false)}>
        <ChevronRight {...icon} /> … [{t('lineCount', last - start + 1)}]
      </button>}
    </div>;
  }

  return <div className={`code-view ${diffMode ? 'diff-view' : ''}`}>
    {search && <form className="find-bar" onSubmit={(event) => {
      event.preventDefault();
      if (search === 'find') cycleMatch(1);
      else if (raw.length && /^\d+$/.test(lineInput)) {
        const maxLine = diffMode ? diffRows.reduce((max, row) => Math.max(max, (row.newLine ?? row.oldLine)!), 1) : raw.length;
        const line = Math.max(1, Math.min(maxLine, Number(lineInput)));
        props.onJump(line);
        setSearch(undefined);
        scroller.current?.focus();
      }
    }}>
      {search === 'find' && <Search {...icon} />}
      <input ref={searchInput} autoFocus aria-label={search === 'find' ? t('findInFile') : t('goToLine')}
        placeholder={search === 'find' ? t('findInFile') : t('goToLine')} inputMode={search === 'line' ? 'numeric' : 'text'}
        value={search === 'find' ? query : lineInput}
        onKeyDown={(event) => {
          if (search === 'find' && event.key === 'Enter') { event.preventDefault(); cycleMatch(event.shiftKey ? -1 : 1); }
        }}
        onChange={(event) => {
          if (search === 'find') { setQuery(event.target.value); setMatchIndex(0); }
          else setLineInput(event.target.value);
        }} />
      {search === 'find' && <>
        <span className="muted match-count">{found.all.length ? matchIndex + 1 : 0}/{found.all.length}</span>
        <button type="button" className="icon-button" aria-label={t('previousMatch')} onClick={() => cycleMatch(-1)}><ChevronUp {...icon} /></button>
        <button type="button" className="icon-button" aria-label={t('nextMatch')} onClick={() => cycleMatch(1)}><ChevronDown {...icon} /></button>
      </>}
      <button type="button" className="icon-button" aria-label={t('close')} onClick={() => { setSearch(undefined); scroller.current?.focus(); }}><X {...icon} /></button>
    </form>}
    {sideBySide && <div className="diff-column-labels"><span>{t('before')}</span><span>{t('after')}</span></div>}
    <div className={`code-scroll ${sideBySide ? 'side-by-side' : ''}`} ref={scroller} tabIndex={0} aria-label={diffMode ? t('diff') : t('sourceCode')}
      onScroll={(event) => { setScrollTop(event.currentTarget.scrollTop); setTooltip(undefined); }}>
      {!rows.length ? <div className="code-empty">{empty}</div> :
        <div className="code-canvas" ref={canvas} style={{ height: virtual.getTotalSize() }}
          onPointerDown={begin} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish}
          onPointerLeave={() => { props.onHover(); setTooltip(undefined); }}>
          {virtual.getVirtualItems().map((item) => {
            const row = rows[item.index]!;
            const first = diffRows[row.start - 1];
            const hunkStart = first && item.index > 0 && hunkStarts.has(first.id);
            return <div key={item.key} ref={virtual.measureElement} data-virtual-index={item.index} style={{ top: item.start }}
              className={`virtual-row${sideBySide ? ' diff-pair' : ''}${hunkStart ? ' hunk-start' : ''}`}>
              {sideBySide ? <>{renderRow(row.old, row.old, 'old')}{renderRow(row.new, row.new, 'new')}</> : renderRow(row.start, row.end)}
              {peek && peekIndex === item.index && <section className="peek-panel" aria-label={t('definitionPeek')} tabIndex={-1}>
                <div className="peek-header">
                  <code className="truncate" title={peekMatch?.filePath}>{peekMatch ? `${peekMatch.filePath}:${peekMatch.startLine}` : peek.name}</code>
                  {peekMatch && <><span className="peek-confidence">{peekMatch.confidence === 'exact' ? t('exact') : t('candidate')}</span>
                    <button type="button" className="subtle-button" onClick={() => { closePeek(); props.onDefinition(peekMatch); }}>{t('openFile')}</button></>}
                  <button type="button" className="icon-button" aria-label={t('closePeek')} onClick={() => { closePeek(); scroller.current?.focus(); }}><X {...icon} /></button>
                </div>
                {!!peek.matches && peek.matches.length > 1 && <div className="peek-tabs" role="tablist" aria-label={t('definitions')}>
                  {peek.matches.map((match, index) => <button type="button" key={index} role="tab" aria-selected={index === peek.active}
                    title={match.filePath} onClick={() => setPeek({ ...peek, active: index })}>
                    {match.filePath.split('/').at(-1)}:{match.startLine}
                  </button>)}
                </div>}
                {peekMatch ? <pre>{peekMatch.snippet || peekMatch.signature}</pre> :
                  <div className="peek-message muted" role="status">{peek.error ? requestErrorText(peek.error, locale) : t(peek.matches ? 'noDefinition' : 'findDefinitions')}</div>}
              </section>}
            </div>;
          })}
        </div>}
    </div>
    {tooltip && !props.overlay && <div className="identifier-tooltip" role="tooltip"
      style={{ left: Math.min(tooltip.x + 10, window.innerWidth - 185), top: Math.min(tooltip.y + 15, window.innerHeight - 24) }}>
      {tooltip.name} <span className="muted">{t('ctrlClick')}</span>
    </div>}
    {showActions && actionTarget && viewport && actionY >= -rowHeight && actionY < viewport.height &&
      <div className="selection-actions" style={{
        left: Math.max(8, Math.min((pointer?.x ?? viewport.left + 80) - viewport.left + 8, viewport.width - 178)),
        top: actionY < 45 ? actionY + rowHeight + 4 : actionY - 34,
      }}>
        <button onClick={() => { setShowActions(false); props.onExplain(actionTarget); }}>{t('explain')}</button>
        <button disabled={actionTarget.diffRows?.every((row) => row.newLine === null)} onClick={() => { setShowActions(false); props.onNote(actionTarget); }}>{t('note')}</button>
        <button onClick={writeSelection}>{t('copy')}</button>
      </div>}
  </div>;
}
