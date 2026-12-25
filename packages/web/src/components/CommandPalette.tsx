import { useLocale } from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { AstSymbol, RepoFileEntry } from '@codescope/shared';
import { Modal } from './Modal';

export function flattenSymbols(symbols: AstSymbol[]): AstSymbol[] {
  return symbols.flatMap((symbol) => [symbol, ...flattenSymbols(symbol.children ?? [])]);
}

function rank(text: string, query: string) {
  if (!query) return 0;
  const lower = text.toLowerCase();
  const direct = lower.indexOf(query);
  if (direct >= 0) return direct ? 70 - Math.min(30, direct) : 100;
  let last = -1;
  let score = 0;
  for (const character of query) {
    const index = lower.indexOf(character, last + 1);
    if (index < 0) return -1;
    score += index === last + 1 || /[/_.-]/.test(lower[index - 1] ?? '/') ? 3 : 1;
    last = index;
  }
  return Math.min(35, score);
}

export function CommandPalette({ files, symbols, onClose, onFile, onSymbol }: {
  files: RepoFileEntry[]; symbols: AstSymbol[]; onClose: () => void;
  onFile: (file: string) => void; onSymbol: (symbol: AstSymbol) => void;
}) {
  const { t } = useLocale();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const entries = useMemo(() => [
    ...files.map((file) => ({ name: file.relPath.split('/').at(-1)!, detail: file.relPath, file: file.relPath })),
    ...flattenSymbols(symbols).map((symbol) => ({ name: symbol.name, detail: `${t(symbol.kind)} · ${t('lineNumber', symbol.startLine)}`, symbol })),
  ], [files, symbols, t]);
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    return entries.map((entry) => ({ entry, score: Math.max(rank(entry.name, term), rank(entry.detail, term)) }))
      .filter(({ score }) => score >= 0).sort((a, b) => b.score - a.score).slice(0, 60).map(({ entry }) => entry);
  }, [entries, query]);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, matches]);

  function select(index: number) {
    const entry = matches[index];
    if (!entry) return;
    if ('file' in entry) onFile(entry.file);
    else onSymbol(entry.symbol);
    onClose();
  }
  return <Modal title={t('jump')} onClose={onClose} className="command-palette">
    <div className="palette-input"><Search size={15} strokeWidth={1.6} />
      <input autoFocus placeholder={t('fileOrSymbol')} aria-label={t('fileOrSymbol')} role="combobox" aria-expanded="true"
        aria-controls="jump-results" aria-activedescendant={matches[active] ? `jump-${active}` : undefined} value={query}
        onChange={(event) => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (matches.length) setActive((previous) => (previous + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
          } else if (event.key === 'Enter') select(active);
        }} />
    </div>
    <div className="palette-results" id="jump-results" role="listbox" ref={list}>
      {matches.map((entry, index) => <button key={index} id={`jump-${index}`} role="option"
        aria-selected={index === active} onMouseMove={() => setActive(index)} onClick={() => select(index)}>
        <span className="truncate">{entry.name}</span><span className="muted truncate">{entry.detail}</span>
      </button>)}
      {!matches.length && <p className="pane-empty">{t('noMatches')}</p>}
    </div>
  </Modal>;
}
