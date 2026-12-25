import { diagnosticText, providerErrorText, useLocale } from '../i18n';
import { useState } from 'react';
import { Copy, ExternalLink } from 'lucide-react';
import type {
  AstSymbol, Diagnostic, ExplainRequest, ExplainStep, OptionalTag, ReviewNote, SelectionSkeleton, SettingsView,
  SidecarSymbolNote, SliceResponse, SymbolMatch, SymbolRelations, SyntacticOccurrence,
} from '@codescope/shared';
import { api, requestErrorText } from '../api';
import { diffContext, matchesHighlight } from '../code-model';
import type { Highlight } from '../code-model';
import type { Explanation } from '../use-explanation';
import { TagPill } from './Sidebar';

export type InspectorTab = 'Explain' | 'Symbol' | 'Notes';
type NoteStatus = ReviewNote['status'];
export type NoteDraft = Pick<ReviewNote, 'filePath' | 'startLine' | 'endLine' | 'snippet' | 'contextHash' | 'symbolName'>;
const tabs = { Explain: 'explain', Symbol: 'symbol', Notes: 'notes' } as const;
const explainErrors = {
  CLOUD_APPROVAL_REQUIRED: 'cloudApproval', LOCAL_ONLY_BLOCKED: 'localOnlyBlocked',
  API_KEY_MISSING: 'apiKeyMissing', UPSTREAM_ERROR: 'providerError', TIMEOUT: 'providerTimeout',
} as const;
const statusAfter: Record<NoteStatus, NoteStatus> = { open: 'verify', verify: 'resolved', resolved: 'open' };
const icon = { size: 14, strokeWidth: 1.6 };
type ProviderPatch = Partial<Pick<SettingsView, 'localOnly' | 'cloudApproved'>> & { cloudApprovedUrl?: string };

function stepTarget(step: ExplainStep): Highlight {
  return { startLine: step.lines[0], endLine: step.lines[1], diffRowIds: step.diffRowIds };
}

export function Inspector(props: {
  tab: InspectorTab; onTab: (tab: InspectorTab) => void;
  symbol?: AstSymbol; ide?: string; file: string; line: number; skeleton?: SelectionSkeleton; context?: string; readyContext?: string;
  identifier?: string; occurrences?: SyntacticOccurrence[]; relations?: SymbolRelations; relationsLoading: boolean; relationsError?: string;
  onDefinition: (target: Pick<SymbolMatch, 'filePath' | 'name' | 'startLine'>) => void; onOccurrence: (line: number) => void;
  explanations: Explanation[]; explanation?: Explanation; pinned: boolean; onPin: () => void;
  onRecall: (entry: Explanation) => void; onRerun: (options: Partial<ExplainRequest>) => void;
  granularity: ExplainRequest['granularity']; tier: ExplainRequest['tier'];
  hasConventions: boolean; includeConventions: boolean; sidecarNotes: SidecarSymbolNote[];
  onStepHover: (target?: Highlight) => void; onStepClick: (target: Highlight) => void;
  codePoint?: { line: number; rowId?: string }; activePoint?: { line: number; rowId?: string };
  onSettings: () => void; onProvider: (patch: ProviderPatch, entry: Explanation) => Promise<void>;
  notes: ReviewNote[]; draft?: NoteDraft; onDraft: () => void; onCancelDraft: () => void;
  onNotesChange: () => Promise<void>; onNoteJump: (note: ReviewNote) => void; onExport: () => Promise<void>;
  onSymbolNote: () => void; symbolTag?: OptionalTag; onSymbolTag: () => void; notify: (message: string) => void;
  diagnostics?: Diagnostic[]; onDiagnostic: (line: number) => void;
  onRunCheckers?: () => void; runningCheckers: boolean;
}) {
  const { locale, t } = useLocale();
  return <aside className="inspector" aria-label={t('inspector')}>
    <div className="pane-tabs" role="tablist" aria-label={t('inspector')}>
      {(['Explain', 'Symbol', 'Notes'] as const).map((tab) => <button key={tab} role="tab"
        aria-selected={props.tab === tab} onClick={() => props.onTab(tab)}>{t(tabs[tab])}</button>)}
    </div>
    <div className="pane-scroll inspector-content" role="tabpanel">
      {(!!props.diagnostics?.length || props.onRunCheckers) && <section className="inspector-section diagnostics">
        <div className="section-heading"><h2>{t('diagnostics')}</h2>
          <span className="muted mono">{props.diagnostics?.length ?? 0}</span>
          {props.onRunCheckers && <button className="subtle-button" disabled={props.runningCheckers}
            onClick={props.onRunCheckers}>{props.runningCheckers ? t('running') : t('runCheckers')}</button>}
        </div>
        {props.diagnostics?.map((diagnostic) => <button key={diagnostic.id} title={diagnostic.ruleId} className="diagnostic-row"
          onClick={() => props.onDiagnostic(diagnostic.line)}><code>{t('lineNumber', diagnostic.line)}</code>
          <span>{diagnosticText(diagnostic, locale)}</span>
          {diagnostic.source === 'external' && <span className="tag-pill">{t('external')}</span>}</button>)}
      </section>}
      {props.tab !== 'Notes' && !!props.sidecarNotes.length && <section className="inspector-section sidecar-notes">
        <div className="section-heading"><h2>Sidecar</h2></div>
        {props.sidecarNotes.map(({ intent, tradeoffs, risks }, index) => <div className="sidecar-note" key={index}>
          <p>{intent}</p>
          {tradeoffs && <div className="fact"><span>{t('tradeoffs')}</span><span>{tradeoffs}</span></div>}
          {!!risks?.length && <ul>{risks.map((risk, index) => <li key={index}>{risk}</li>)}</ul>}
        </div>)}
      </section>}
      {props.tab === 'Explain' && <ExplainPane {...props} />}
      {props.tab === 'Symbol' && <SymbolPane {...props} />}
      {props.tab === 'Notes' && <NotesPane {...props} />}
    </div>
  </aside>;
}

function ExplainPane(props: Parameters<typeof Inspector>[0]) {
  const { locale, t } = useLocale();
  const { explanation, skeleton, file, line, context } = props;
  const displayed = explanation?.slice?.skeleton ?? skeleton;
  const error = explanation?.error;
  const errorText = error && providerErrorText(t, t(error.code ? explainErrors[error.code] : 'requestFailed'), error.detail);
  const [working, setWorking] = useState(false);

  async function copyContext() {
    try {
      const input = explanation?.input;
      let text = explanation?.slice?.context.formattedText;
      if (!text && input?.mode === 'diff') {
        text = diffContext(input.path, input.diffRows ?? [], t);
      }
      if (!text && !input && skeleton?.diffStats) text = props.readyContext;
      if (!text && (input?.path ?? file)) {
        try {
          const slice = await api<SliceResponse>('context/slice', {
            method: 'POST', body: { path: input?.path ?? file, startLine: input?.startLine ?? skeleton?.startLine ?? line,
              endLine: input?.endLine ?? skeleton?.endLine ?? line, includeCrossFile: true },
          });
          text = slice.context.formattedText;
        } catch (error) {
          if (!context || (input && input.path !== file)) throw error;
          text = context;
        }
      }
      if (!text) { props.notify(t('contextUnavailable')); return; }
      try { await navigator.clipboard.writeText(text); }
      catch { props.notify(t('clipboardUnavailable')); return; }
      props.notify(t('contextCopied'));
    } catch (error) { props.notify(requestErrorText(error, locale)); }
  }

  async function updateProvider(patch: ProviderPatch) {
    if (!explanation) return;
    setWorking(true);
    try { await props.onProvider(patch, explanation); }
    catch (error) { props.notify(requestErrorText(error, locale)); }
    finally { setWorking(false); }
  }

  return <>
    <div className="inspector-toolbar">
      <select aria-label={t('explanationHistory')} value={explanation?.id ?? ''} onChange={(event) => {
        const entry = props.explanations.find(({ id }) => id === Number(event.target.value));
        if (entry) props.onRecall(entry);
      }}>
        <option value="" disabled>{t('history')}</option>
        {props.explanations.map((entry) => <option key={entry.id} value={entry.id}>
          {entry.input.path.split('/').at(-1)} · {entry.input.mode === 'diff' ? t('diff') : t('lineNumber', entry.input.startLine)}
        </option>)}
      </select>
      <button className="subtle-button" aria-pressed={props.pinned} onClick={props.onPin}>{t('pin')}</button>
    </div>
    <section className="inspector-section skeleton">
      <div className="section-heading"><h2>{t('staticSkeleton')}</h2>
        {displayed && <span className="muted mono">{t(displayed.lineCount === 1 ? 'oneLine' : 'lineCount', displayed.lineCount)}</span>}
      </div>
      {displayed?.enclosingSignature && <pre className="signature">{displayed.enclosingSignature}</pre>}
      {displayed?.diffStats && <div className="fact"><span>{t('diff')}</span><code>+{displayed.diffStats.added} −{displayed.diffStats.deleted}</code></div>}
      {displayed && <dl className="facts">
        <div className="fact"><dt>{t('calls')}</dt><dd>{displayed.calls.join(', ') || '—'}</dd></div>
        <div className="fact"><dt>{t('assignments')}</dt><dd>{displayed.assignments.join(', ') || '—'}</dd></div>
      </dl>}
      <div className="button-row">
        <button className="outlined" disabled={!displayed && !explanation && !context} onClick={() => void copyContext()}><Copy {...icon} /> {t('copyContext')}</button>
        {explanation?.error?.code === 'API_KEY_MISSING' && <button className="subtle-button" onClick={props.onSettings}>{t('configureSettings')}</button>}
      </div>
    </section>
    <section className="inspector-section">
      <div className="section-heading"><h2>{t('explanation')}</h2>{explanation?.pending && <span className="muted">{t('streaming')}</span>}</div>
      <div className="explain-controls">
        <div className="segmented" aria-label={t('granularity')}>
          <button aria-pressed={props.granularity !== 'line'} onClick={() => props.onRerun({ granularity: 'block' })}>{t('byBlock')}</button>
          <button aria-pressed={props.granularity === 'line'} onClick={() => props.onRerun({ granularity: 'line' })}>{t('byLine')}</button>
        </div>
        <div className="segmented" aria-label={t('modelTier')}>
          <button aria-pressed={props.tier !== 'deep'} onClick={() => props.onRerun({ tier: 'fast' })}>{t('fast')}</button>
          <button aria-pressed={props.tier === 'deep'} onClick={() => props.onRerun({ tier: 'deep' })}>{t('deep')}</button>
        </div>
        {props.hasConventions && <button className="subtle-button" aria-pressed={props.includeConventions}
          onClick={() => props.onRerun({ includeConventions: !props.includeConventions })}>{t('conventions')}</button>}
      </div>
      {!!explanation?.requestFailure && <p className="quiet-error" role="status">{requestErrorText(explanation.requestFailure, locale)}</p>}
      {error && (error.code === 'CLOUD_APPROVAL_REQUIRED'
        ? <div className="approval">
          <p>{errorText}</p>
          {error.baseUrl && <code>{error.baseUrl}</code>}
          <pre>{error.preview}</pre>
          <div className="button-row"><button disabled={working || !error.baseUrl} className="primary"
            onClick={() => void updateProvider({ localOnly: false, cloudApproved: true, cloudApprovedUrl: error.baseUrl })}>{t('approveSend')}</button>
            <button disabled={working} className="outlined" onClick={() => void updateProvider({ localOnly: true, cloudApproved: false })}>{t('localOnly')}</button></div>
        </div> : <p className="quiet-error" role="status">{errorText}
          {error.code === 'LOCAL_ONLY_BLOCKED' && <button className="subtle-button" onClick={props.onSettings}>{t('settings')}</button>}</p>)}
      {explanation?.summary && <div className="summary">
        <p>{explanation.summary.purpose}</p>
        {explanation.summary.inputs.length > 0 && <div className="fact"><span>{t('inputs')}</span><span>{explanation.summary.inputs.join(' · ')}</span></div>}
        {explanation.summary.effects.length > 0 && <div className="fact"><span>{t('effects')}</span><span>{explanation.summary.effects.join(' · ')}</span></div>}
        {explanation.summary.externals.length > 0 && <div className="external-badges">
          <span className="muted">{t('externals')}</span>{explanation.summary.externals.map((name, index) => <code className="tag-pill" key={index}>{name}</code>)}
        </div>}
      </div>}
      {explanation?.raw && <pre className="signature">{explanation.raw}</pre>}
      {explanation?.steps.map((step, index) => {
        const target = stepTarget(step);
        const point = props.codePoint ?? props.activePoint;
        const active = point && matchesHighlight(target, point.line, point.rowId);
        return <button key={index} className={`step ${active ? 'step-active' : ''}`}
          onMouseEnter={() => props.onStepHover(target)} onMouseLeave={() => props.onStepHover()}
          onFocus={() => props.onStepHover(target)} onBlur={() => props.onStepHover()}
          onClick={() => props.onStepClick(target)}>
          <span className="step-heading"><strong>{step.label}</strong><code>{step.lines.join('–')}</code></span>
          <span>{step.logic}</span>
        </button>;
      })}
      {explanation?.model && <p className="muted model-label">{explanation.model}{explanation.cached ? ` · ${t('cached')}` : ''}</p>}
    </section>
    {!!explanation?.findings.length && <section className="inspector-section findings">
      <div className="section-heading"><h2>{t('conventionsRisks')}</h2></div>
      {explanation.findings.map(({ kind, text, lines }, index) => {
        const diffRows = explanation.input.diffRows;
        const rowIds = lines && diffRows?.filter((row) => {
          const line = row.newLine ?? row.oldLine!;
          return line >= lines[0] && line <= lines[1];
        }).map(({ id }) => id);
        return <div className="finding" key={index}>
          <div className="finding-heading"><span className="tag-pill">{t(kind)}</span>
            {lines && <button className="subtle-button mono" onClick={() =>
              props.onStepClick({ startLine: lines[0], endLine: lines[1], diffRowIds: rowIds?.length ? rowIds : undefined })}>
              {t('lineNumber', lines[0] === lines[1] ? lines[0] : lines.join('–'))}
            </button>}
          </div>
          <p>{text}</p>
        </div>;
      })}
    </section>}
  </>;
}

function SymbolPane({ symbol, ide, identifier, occurrences, relations, relationsLoading, relationsError,
  onDefinition, onOccurrence, symbolTag: tag, onSymbolTag, onSymbolNote }: Parameters<typeof Inspector>[0]) {
  const { t } = useLocale();
  const name = identifier ?? symbol?.name;
  const kind = relations?.kind ?? symbol?.kind;
  const declaredType = relations?.declaredType ?? symbol?.valueType;
  return <section className="inspector-section symbol-pane">
    {name ? <div className="section-heading"><h2>{name}</h2>{tag && <TagPill tag={tag} />}
      <span className="muted">{t(kind ?? 'selectedIdentifier')}</span></div> : <p className="muted">{t('noSymbol')}</p>}
    {declaredType && <div className="fact"><span>{t('declaredType')}</span><code>{declaredType}</code></div>}
    {symbol ? <>
      <pre className="signature">{symbol.signature}</pre>
      <div className="fact"><span>{t('lines')}</span><code>{symbol.startLine}–{symbol.endLine}</code></div>
      {!!symbol.params?.length && <dl className="facts">{symbol.params.map((param, index) => <div key={index} className="fact">
        <dt>{param.name}</dt><dd>{param.type ?? '—'}</dd>
      </div>)}</dl>}
      {!!symbol.children?.length && <ul className="symbol-children">{symbol.children.map((child, index) =>
        <li key={index}><code>{child.name}</code><span className="muted">{t(child.kind)}</span></li>)}</ul>}
    </> : null}
    {relationsLoading && <p className="muted" role="status">{t('loadingRelations')}</p>}
    {relationsError && <p className="quiet-error" role="status">{relationsError}</p>}
    {!!relations?.typeMatches.length && <section className="symbol-links">
      <h3>{t('typeDefinitions')}</h3>
      <ul>{relations.typeMatches.map((match) => <li key={`${match.filePath}:${match.startLine}:${match.signature}`}>
        <button title={match.signature} onClick={() => onDefinition(match)}>
          <code>{match.name}</code><small title={match.filePath}>{match.filePath}:{match.startLine}</small>
        </button>
      </li>)}</ul>
    </section>}
    {relations && (['usedBy', 'uses'] as const).map((direction) => <section key={direction} className="symbol-links">
      <h3>{t(direction)}</h3>
      {relations[direction].length ? <ul>{relations[direction].map(({ name, filePath, line, signature }) =>
        <li key={`${filePath}:${line}:${signature}:${name}`}>
          <button title={signature} onClick={() => onDefinition({ name, filePath, startLine: line })}>
            <code>{name}</code><small title={filePath}>{filePath}:{line}</small>
          </button>
        </li>)}</ul> : <span className="muted">{t('noRelations')}</span>}
    </section>)}
    {!!occurrences?.length && <section className="symbol-links">
      <h3>{t('inFileOccurrences')}</h3>
      {(['decl', 'write', 'read'] as const).map((role) => {
        const lines = [...new Set(occurrences.filter((mark) => mark.role === role).map((mark) => mark.line))];
        return lines.length > 0 && <div className="occurrence-links" key={role}>
          <span className="muted">{t(role)}</span>
          {lines.map((line) => <button className="tag-pill" key={line} onClick={() => onOccurrence(line)}>{t('lineNumber', line)}</button>)}
        </div>;
      })}
    </section>}
    <div className="button-row">{ide && <a className="outlined button-link" href={ide}><ExternalLink {...icon} /> {t('openIde')}</a>}
      {symbol && <><button className="outlined" onClick={onSymbolNote}>{t('addNote')}</button>
        <button className="subtle-button" onClick={onSymbolTag}>{t(tag ? 'editTag' : 'tagSymbol')}</button></>}</div>
  </section>;
}

function NotesPane(props: Parameters<typeof Inspector>[0]) {
  const { locale, t } = useLocale();
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string>();
  const notes = all ? props.notes : props.notes.filter((note) => note.filePath === props.file);

  async function mutate(action: () => Promise<unknown>) {
    setBusy(true);
    try { await action(); await props.onNotesChange(); return true; }
    catch (error) { props.notify(requestErrorText(error, locale)); return false; }
    finally { setBusy(false); }
  }

  async function exportPrompt() {
    setBusy(true);
    try {
      const { prompt } = await api<{ prompt: string }>('notes/export', {
        method: 'POST', body: { ids: notes.map(({ id }) => id), saveSnapshot: false, locale },
      });
      try { await navigator.clipboard.writeText(prompt); }
      catch { props.notify(t('clipboardUnavailable')); return; }
      await props.onExport();
      props.notify(t('promptCopied'));
    } catch (error) { props.notify(requestErrorText(error, locale)); }
    finally { setBusy(false); }
  }

  return <section className="inspector-section notes-pane">
    <div className="section-heading">
      <div className="segmented" aria-label={t('notesFilter')}><button aria-pressed={!all} onClick={() => setAll(false)}>{t('file')}</button>
        <button aria-pressed={all} onClick={() => setAll(true)}>{t('all')}</button></div>
      <button className="subtle-button" disabled={busy} onClick={() => void exportPrompt()}><Copy {...icon} /> {t('exportPrompt')}</button>
    </div>
    {props.draft ? <NoteComposer key={`${props.draft.filePath}:${props.draft.startLine}`} draft={props.draft}
      busy={busy} onCancel={props.onCancelDraft} onSave={async (comment, tag) => {
        if (await mutate(() => api('notes', { method: 'POST', body: { ...props.draft, comment, tag } }))) props.onCancelDraft();
      }} /> : <button className="outlined add-note" disabled={!props.file} onClick={props.onDraft}>{t('addNote')}</button>}
    {notes.map((note) => <article className="note" key={note.id}>
      <div className="section-heading">
        <button className="note-location truncate" title={note.filePath} onClick={() => props.onNoteJump(note)}>
          {note.filePath.split('/').at(-1)} · {t('lineNumber', note.endLine === note.startLine ? note.startLine : `${note.startLine}–${note.endLine}`)}
        </button>
        <button disabled={busy} className="tag-pill status-pill" title={t('setStatus', t(statusAfter[note.status]))}
          onClick={() => void mutate(() => api(`notes/${note.id}`, { method: 'PATCH', body: { status: statusAfter[note.status] } }))}>{t(note.status)}</button>
      </div>
      {note.tag && <span className="tag-pill">{note.tag}</span>}
      <p>{note.comment}</p>
      {confirmId === note.id ? <div className="button-row"><button onClick={() => setConfirmId(undefined)}>{t('cancel')}</button>
        <button disabled={busy} onClick={async () => {
          if (await mutate(() => api(`notes/${note.id}`, { method: 'DELETE' }))) setConfirmId(undefined);
        }}>{t('confirmDelete')}</button></div> : <button className="subtle-button" onClick={() => setConfirmId(note.id)}>{t('delete')}</button>}
    </article>)}
    {!notes.length && !props.draft && <p className="muted">{t('noNotes')}</p>}
  </section>;
}

function NoteComposer({ draft, busy, onSave, onCancel }: {
  draft: NoteDraft; busy: boolean; onSave: (comment: string, tag: string) => void; onCancel: () => void;
}) {
  const { t } = useLocale();
  const [comment, setComment] = useState('');
  const [tag, setTag] = useState('');
  return <form className="note-composer" onSubmit={(event) => {
    event.preventDefault();
    if (comment.trim()) onSave(comment.trim(), tag.trim());
  }}>
    <span className="muted mono">{draft.filePath.split('/').at(-1)} · {t('lineNumber', draft.endLine === draft.startLine ? draft.startLine : `${draft.startLine}–${draft.endLine}`)}</span>
    <textarea autoFocus aria-label={t('note')} placeholder={t('note')} rows={3} required value={comment} onChange={(event) => setComment(event.target.value)} />
    <input aria-label={t('noteTag')} placeholder={t('tag')} value={tag} onChange={(event) => setTag(event.target.value)} />
    <div className="button-row"><button type="button" onClick={onCancel}>{t('cancel')}</button><button className="primary" disabled={busy || !comment.trim()}>{t('saveNote')}</button></div>
  </form>;
}
