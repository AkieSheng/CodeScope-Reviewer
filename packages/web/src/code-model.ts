import type { Translate } from './i18n';
import type { AstSymbol, DiffMode, DiffRow, FileDiff, Language, ThemeId } from '@codescope/shared';

export const diffModes = ['working', 'staged', 'head', 'branch', 'commit'] as const satisfies readonly DiffMode[];
export const themeLabels: Record<ThemeId, string> = {
  system: 'System',
  'github-dark-default': 'GitHub Dark Default',
  'dark-plus': 'Dark+',
  'one-dark-pro': 'One Dark Pro',
  'catppuccin-mocha': 'Catppuccin Mocha',
  'github-light-default': 'GitHub Light Default',
  'light-plus': 'Light+',
  'one-light': 'One Light',
  'catppuccin-latte': 'Catppuccin Latte',
};

export function observeDisk(previous: { baseline?: string; latest?: string }, fingerprint: string) {
  const baseline = previous.baseline ?? fingerprint;
  return { baseline, latest: fingerprint, changed: fingerprint !== baseline,
    refreshSnapshot: previous.latest !== undefined && previous.latest !== fingerprint };
}

export function changedPaths(statuses: Record<string, string>, sinceExport?: readonly string[]) {
  const included = sinceExport && new Set(sinceExport);
  return Object.keys(statuses).sort().filter((file) => !included || included.has(file));
}

export function symbolKey(file: string, symbol: AstSymbol) {
  return `${file}::${symbol.name}@${symbol.signatureHash}`;
}

export interface CodeToken { content: string; color?: string; fontStyle?: number }
export interface HighlightJob {
  id: number;
  lines: string[];
  language: Language;
  theme: Exclude<ThemeId, 'system'>;
  background: string;
  foreground: string;
  firstLine: number;
}
export interface HighlightChunk { id: number; start: number; lines: CodeToken[][] }
export interface Selection {
  anchorLine: number;
  anchorCol: number;
  focusLine: number;
  focusCol: number;
  mode: 'line' | 'char';
  side?: DiffSide;
}
export type DiffSide = 'old' | 'new';

export function alignDiff(diff?: FileDiff): Array<Partial<Record<DiffSide, number>>> {
  const plan: Array<Partial<Record<DiffSide, number>>> = [];
  let line = 0;
  for (const { rows } of diff?.hunks ?? []) {
    let removed: number[] = [];
    let added: number[] = [];
    function flush() {
      for (let index = 0; index < Math.max(removed.length, added.length); index++) {
        plan.push({ old: removed[index], new: added[index] });
      }
      removed = [];
      added = [];
    }
    for (const row of rows) {
      line++;
      if (row.kind === 'del') removed.push(line);
      else if (row.kind === 'add') added.push(line);
      else {
        flush();
        plan.push({ old: line, new: line });
      }
    }
    flush();
  }
  return plan;
}

export function indentColumns(text: string) {
  let columns = 0;
  for (const char of text) {
    if (char === ' ') columns++;
    else if (char === '\t') columns += 4 - columns % 4;
    else break;
  }
  return columns;
}
export interface Span { start: number; end: number }
export type Highlight = { startLine: number; endLine: number; diffRowIds?: string[] };
export type CodeTarget = Highlight & { diffRows?: DiffRow[] };

export function ordered(selection: Selection) {
  const { anchorLine, anchorCol, focusLine, focusCol } = selection;
  return anchorLine < focusLine || (anchorLine === focusLine && anchorCol <= focusCol)
    ? { start: anchorLine, end: focusLine, from: anchorCol, to: focusCol }
    : { start: focusLine, end: anchorLine, from: focusCol, to: anchorCol };
}

export function identifiers(text: string) {
  return Array.from(text.matchAll(/#?[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu),
    (match) => ({ start: match.index, end: match.index + match[0].length, text: match[0] }));
}

export function findSpans(text: string, query: string): Span[] {
  if (!query) return [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  return Array.from(text.matchAll(expression), (match) => ({ start: match.index, end: match.index + match[0].length }));
}

export function splitTokens(tokens: CodeToken[], layers: Array<{ spans: Span[]; className: string }>) {
  const marks = layers.flatMap(({ spans, className }) => spans.filter(({ start, end }) => end > start)
    .flatMap(({ start, end }) => [{ at: start, className, add: 1 }, { at: end, className, add: -1 }]))
    .sort((a, b) => a.at - b.at);
  const active = new Map<string, number>();
  let mark = 0;
  let offset = 0;
  return tokens.flatMap((token) => {
    const end = offset + token.content.length;
    const parts = [];
    const start = offset;
    while (offset < end) {
      while (mark < marks.length && marks[mark]!.at <= offset) {
        const { className, add } = marks[mark++]!;
        active.set(className, (active.get(className) ?? 0) + add);
      }
      const next = Math.min(end, marks[mark]?.at ?? end);
      parts.push({
        ...token, content: token.content.slice(offset - start, next - start),
        className: [...active].filter(([, count]) => count > 0).map(([name]) => name).join(' '),
      });
      offset = next;
    }
    return parts;
  });
}

export function matchesHighlight(target: Highlight | undefined, line: number, rowId?: string) {
  if (!target) return false;
  return target.diffRowIds?.length
    ? !!rowId && target.diffRowIds.includes(rowId)
    : line >= target.startLine && line <= target.endLine;
}

export function diffContext(path: string, rows: DiffRow[], t: Translate) {
  const before = rows.filter(({ oldLine }) => oldLine !== null)
    .map((row) => `[${row.id}] ${row.kind === 'del' ? '-' : ' '} ${row.oldLine}| ${row.text}`).join('\n');
  const after = rows.filter(({ newLine }) => newLine !== null)
    .map((row) => `[${row.id}] ${row.kind === 'add' ? '+' : ' '} ${row.newLine}| ${row.text}`).join('\n');
  return `# ${path}\n\n## ${t('before')}\n${before || t('empty')}\n\n## ${t('after')}\n${after || t('empty')}`;
}

export function ideUrl(protocol: string, root: string, filePath: string, line: number) {
  const fullPath = `${root.replace(/[\\/]+$/, '')}/${filePath}`.replace(/\\/g, '/');
  const parts = fullPath.split('/').map((segment, index) =>
    index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment));
  return `${protocol}://file${fullPath.startsWith('/') ? '' : '/'}${parts.join('/')}:${line}:1`;
}
