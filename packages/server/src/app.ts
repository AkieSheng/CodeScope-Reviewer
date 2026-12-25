import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import serveStatic from '@fastify/static';
import fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { languageForPath, sourceLines } from '@codescope/shared';
import type { AstSymbol, Diagnostic, OptionalTag, RepoInfo, ReviewNote, WorkspaceSummary, WorkspacesView } from '@codescope/shared';
import { RepoSymbolIndex } from './ast/index.js';
import { AstService } from './ast/service.js';
import { ExplainCache } from './cache.js';
import { runExternalCheckers } from './checkers.js';
import { readRepoConventions } from './conventions.js';
import { readNormalizedDocument } from './document.js';
import { ExplainService } from './explain/service.js';
import { getDiffFiles, getDiskStatus, getFileDiffDetails, getGitLog, getGitOverview, listRepoFiles, readDiffRevision } from './git.js';
import { RepoPathError, addApiGuard, createSessionToken, isMissingPath, normalizeRepoPath, resolveDataPath, resolveSafeRepoPath } from './security.js';
import { SettingsStore, settingsTestSchema } from './settings.js';
import { SidecarStore } from './sidecar.js';
import {
  NoteStore, SnapshotStore, TagStore, exportNotesPrompt, noteInputSchema, notePatchSchema, parseSymbolTarget,
  tagInputSchema, tagTargetSchema, tryReadSource, userDataRoot, workspaceDataDir,
} from './storage.js';
import { listWorkspaceDirectories, pickFolderNative, resolveWorkspace, sameWorkspace, WorkspaceRegistry } from './workspaces.js';

export const defaultPort = 4317;
export const loopbackHost = '127.0.0.1';

export interface ServerOptions {
  repoRoot?: string;
  port?: number;
  token?: string;
  dataDir?: string;
  settingsFile?: string;
  cacheDir?: string;
  ttftTimeoutMs?: number;
  staticDir?: string;
  sidecarFile?: string;
  baseDir?: string;
  registryFile?: string;
  autoRestore?: boolean;
  pickFolder?: (signal: AbortSignal) => Promise<string | null>;
}

interface WorkspaceSession {
  summary: WorkspaceSummary;
  repoRootReal: string;
  tags: TagStore;
  notes: NoteStore;
  snapshots: SnapshotStore;
  sidecar: SidecarStore;
  index: RepoSymbolIndex;
  explain: ExplainService;
  externalDiagnostics: Map<string, Diagnostic[]>;
  checkerRevision: number;
  checkerRun?: { revision: number; result: ReturnType<typeof runExternalCheckers> };
}

const fileQuery = z.strictObject({ path: z.string().min(1) });
const workspaceDirsQuery = z.strictObject({ path: z.string().optional() });
const logQuery = z.strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const diffFilesQuery = z.strictObject({
  mode: z.enum(['working', 'staged', 'head', 'branch', 'commit']),
  base: z.string().optional(),
  commit: z.string().optional(),
});
const diffQuery = diffFilesQuery.extend({
  path: fileQuery.shape.path,
  ignoreWhitespace: z.enum(['0', '1']).default('0'),
});
const lookupQuery = z.strictObject({ name: z.string().trim().min(1), from: fileQuery.shape.path });
const relationsQuery = fileQuery.extend({
  name: lookupQuery.shape.name, line: z.coerce.number().int().positive().optional(),
  kind: z.enum(['namespace', 'class', 'struct', 'enum', 'interface', 'function', 'method', 'uniform', 'buffer', 'field', 'alias', 'parameter']).optional(),
});
const egoQuery = fileQuery.extend({
  kind: z.enum(['calls', 'types', 'files']), symbol: z.string().min(1).optional(), line: z.coerce.number().int().positive().optional(),
  depth: z.coerce.number().int().min(1).max(2).default(1), diffMode: diffFilesQuery.shape.mode.default('working'),
  skipUp: z.coerce.number().int().nonnegative().optional(), skipDown: z.coerce.number().int().nonnegative().optional(),
  base: diffFilesQuery.shape.base, commit: diffFilesQuery.shape.commit,
});
const sliceInput = fileQuery.extend({ startLine: z.int().positive(), endLine: z.int().positive(), includeCrossFile: z.boolean().default(false) })
  .refine(({ startLine, endLine }) => endLine >= startLine, { path: ['endLine'], message: 'Must be at least startLine' });
const noteQuery = z.strictObject({ filePath: z.string().min(1).optional() });
const noteId = z.strictObject({ id: z.uuid() });
const localeInput = z.enum(['zh', 'en']);
const exportInput = z.strictObject({
  ids: z.array(z.uuid()).optional(), saveSnapshot: z.boolean().default(true), locale: localeInput.optional(),
});
const diffRowInput = z.strictObject({
  id: z.string().min(1), kind: z.enum(['add', 'del', 'context']), text: z.string(),
  oldLine: z.int().positive().nullable(), newLine: z.int().positive().nullable(),
}).refine(({ kind, oldLine, newLine }) => (oldLine === null) === (kind === 'add') &&
  (newLine === null) === (kind === 'del'), { message: 'Line numbers must match the diff row kind' });
const explainInput = fileQuery.extend({
  approvedBaseUrl: z.string().optional(),
  locale: localeInput.default('zh'),
  granularity: z.enum(['block', 'line']).default('block'),
  tier: z.enum(['fast', 'deep']).default('fast'),
  includeConventions: z.boolean().optional(),
  bypassCache: z.boolean().optional(),
});
const explainRequest = z.discriminatedUnion('mode', [
  explainInput.extend({ mode: z.literal('code'), startLine: z.int().positive(), endLine: z.int().positive() })
    .refine(({ startLine, endLine }) => endLine >= startLine, { path: ['endLine'], message: 'Must be at least startLine' }),
  explainInput.extend({ mode: z.literal('diff'), diffRows: z.array(diffRowInput).min(1) })
    .refine(({ diffRows }) => new Set(diffRows.map(({ id }) => id)).size === diffRows.length,
      { path: ['diffRows'], message: 'Diff row IDs must be unique' }),
]);

function abortOnDisconnect(request: FastifyRequest, reply: FastifyReply) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const requestClosed = () => { if (!request.raw.complete) abort(); };
  request.raw.on('close', requestClosed);
  request.raw.on('aborted', abort);
  reply.raw.on('close', abort);
  if (request.raw.aborted || reply.raw.destroyed) abort();
  return { signal: controller.signal, dispose: () => {
    request.raw.off('close', requestClosed);
    request.raw.off('aborted', abort);
    reply.raw.off('close', abort);
  } };
}

export function createServer({
  repoRoot, port = defaultPort, token = createSessionToken(), dataDir, settingsFile, cacheDir, ttftTimeoutMs, staticDir, sidecarFile,
  baseDir = dataDir ?? userDataRoot(), registryFile = path.join(baseDir, 'workspaces.json'), autoRestore = true, pickFolder,
}: ServerOptions) {
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error('Invalid session token');

  const app = fastify();
  const ast = new AstService();
  const settings = new SettingsStore({ settingsFile, baseDir });
  const cache = new ExplainCache({ cacheDir, baseDir });
  const registry = new WorkspaceRegistry(registryFile);
  const initialRoot = repoRoot === undefined ? undefined : resolveWorkspace(repoRoot);
  let active: WorkspaceSession | null = null;
  let switching = Promise.resolve();
  let browsing = false;

  function activate(repoRootReal: string) {
    const storeDir = initialRoot && sameWorkspace(initialRoot, repoRootReal) && dataDir
      ? dataDir : workspaceDataDir(repoRootReal, baseDir);
    // Explicit dataDir keeps the storage layout used by existing fixtures.
    if (!dataDir && [registryFile, storeDir, settingsFile ?? path.join(baseDir, 'settings.json'),
      cacheDir ?? path.join(baseDir, 'explain-cache')].some((file) => {
      const relative = path.relative(repoRootReal, resolveDataPath(file));
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) throw new RepoPathError('Workspace contains CodeScope data storage', 400);

    if (active && sameWorkspace(active.repoRootReal, repoRootReal)) {
      active.summary = registry.record(repoRootReal);
      return null;
    }
    const sidecar = new SidecarStore(repoRootReal, !active ? sidecarFile : undefined, storeDir);
    const index = new RepoSymbolIndex(repoRootReal);
    const previous = active;
    active = {
      summary: registry.record(repoRootReal), repoRootReal, sidecar, index,
      tags: new TagStore(repoRootReal, storeDir), notes: new NoteStore(repoRootReal, storeDir),
      snapshots: new SnapshotStore(repoRootReal, storeDir),
      explain: new ExplainService({ repoRootReal, ast, index, settings, cache, ttftTimeoutMs }),
      externalDiagnostics: new Map(), checkerRevision: 0,
    };
    return previous;
  }

  if (initialRoot) activate(initialRoot);
  else if (autoRestore) {
    for (const { root } of registry.list()) {
      try { activate(resolveWorkspace(root)); break; }
      catch (error) {
        if (!(error instanceof RepoPathError) || error.statusCode !== 404) {
          console.warn('Could not restore workspace', root, error instanceof Error ? error.message : error);
        }
      }
    }
  }

  function workspaces(): WorkspacesView {
    return { active: active?.summary ?? null, recent: registry.list() };
  }

  async function switchWorkspace(target: string) {
    const next = switching.then(async () => {
      await activate(resolveWorkspace(target))?.index.close();
      return workspaces();
    });
    switching = next.then(() => {}, () => {});
    return next;
  }

  function workspace(request: FastifyRequest): WorkspaceSession {
    if (!active) throw new RepoPathError('No workspace selected', 409);
    const expected = request.headers['x-codescope-workspace'];
    if (expected !== undefined && expected !== encodeURIComponent(active.repoRootReal)) {
      throw new RepoPathError('Workspace has changed', 409);
    }
    return active;
  }

  const fileKey = (filePath: string) => process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  app.addHook('onClose', async () => { await Promise.all([ast.close(), active?.index.close()]); });
  addApiGuard(app, port, token);
  if (staticDir) {
    const root = path.resolve(staticDir);
    app.register(serveStatic, { root: path.join(root, 'assets'), prefix: '/assets/', index: false, dotfiles: 'deny' });
    app.get('/', (_request, reply) => reply.header('Cache-Control', 'no-cache')
      .sendFile('index.html', root, { cacheControl: false }));
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      const key = issue?.path.join('.');
      const message = issue?.message ?? 'Invalid request';
      return reply.code(400).send({ error: key ? `${key}: ${message}` : message });
    }
    if (error instanceof RepoPathError) return reply.code(error.statusCode).send({ error: error.message });
    if (isMissingPath(error)) return reply.code(404).send({ error: 'File not found' });
    const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500 && error instanceof Error) {
      return reply.code(status).send({ error: error.message });
    }
    request.log.error(error);
    return reply.code(500).send({ error: 'Internal server error' });
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/workspaces', async () => workspaces());
  app.post('/api/workspaces/open', async (request) => switchWorkspace(fileQuery.parse(request.body).path));
  app.post('/api/workspaces/browse', async (request, reply) => {
    if (!pickFolder && process.platform !== 'win32') return { path: null, cancelled: false, unsupported: true };
    if (browsing) throw new RepoPathError('A folder picker is already open', 409);
    const disconnect = abortOnDisconnect(request, reply);
    browsing = true;
    try {
      const selected = await (pickFolder ?? pickFolderNative)(disconnect.signal);
      return { path: selected, cancelled: selected === null };
    } catch {
      if (disconnect.signal.aborted) return { path: null, cancelled: true };
      throw new RepoPathError('Could not open the native folder picker', 400);
    } finally {
      browsing = false;
      disconnect.dispose();
    }
  });
  app.get('/api/workspaces/dirs', async (request) => listWorkspaceDirectories(workspaceDirsQuery.parse(request.query).path));
  app.delete('/api/workspaces/recent', async (request) => {
    registry.remove(fileQuery.parse(request.query).path);
    return workspaces();
  });

  app.get('/api/repo', async (request): Promise<RepoInfo> => {
    const { repoRootReal, index } = workspace(request);
    const { force } = z.strictObject({ force: z.literal('1').optional() }).parse(request.query);
    const git = await getGitOverview(repoRootReal);
    const entries = await listRepoFiles(repoRootReal, git.isGitRepo);
    const working = new Map(Object.entries(git.workingStatusMap));
    const staged = new Map(Object.entries(git.stagedStatusMap));
    const refreshed = index.refresh(entries, new Set([...working.keys(), ...staged.keys()]), force === '1')
      .catch((error) => console.warn('Could not refresh symbol index', error));
    if (force) await refreshed;
    const paths = new Set([...entries.map(({ relPath }) => relPath), ...working.keys(), ...staged.keys()]);
    const files = [...paths].sort().map((relPath) => {
      const status = working.get(relPath) ?? staged.get(relPath);
      const entry = { relPath, language: languageForPath(relPath) };
      return status ? { ...entry, gitStatus: status } : entry;
    });
    return { name: path.basename(repoRootReal) || repoRootReal, root: repoRootReal, git, files };
  });

  app.get('/api/file', async (request) => readNormalizedDocument(workspace(request).repoRootReal, fileQuery.parse(request.query).path));
  app.get('/api/ast', async (request) => ast.parseFile(readNormalizedDocument(workspace(request).repoRootReal, fileQuery.parse(request.query).path)));
  app.get('/api/git/log', async (request) => getGitLog(workspace(request).repoRootReal, logQuery.parse(request.query).limit));
  app.get('/api/symbols/lookup', async (request) => {
    const { index } = workspace(request);
    const { name, from } = lookupQuery.parse(request.query);
    return index.lookupDefinition(name, normalizeRepoPath(from));
  });
  app.get('/api/symbols/relations', async (request) => {
    const { index } = workspace(request);
    const { path, ...selection } = relationsQuery.parse(request.query);
    return index.getRelations({ filePath: normalizeRepoPath(path), ...selection });
  });
  app.get('/api/graph/ego', async (request) => {
    const { repoRootReal, index } = workspace(request);
    const { path, kind, symbol, line, depth, skipUp, skipDown, diffMode, base, commit } = egoQuery.parse(request.query);
    const filePath = normalizeRepoPath(path);
    const changedFiles = diffMode === 'branch' && !base || diffMode === 'commit' && !commit ? {} :
      await getDiffFiles(repoRootReal, diffMode, diffMode === 'commit' ? commit : base);
    return index.buildEgoGraph({ kind, filePath, symbolName: symbol, line, depth, skipUp, skipDown,
      changedFiles: new Set(Object.keys(changedFiles)) });
  });
  app.get('/api/rules/diagnostics', async (request) => {
    const { repoRootReal, externalDiagnostics } = workspace(request);
    const document = readNormalizedDocument(repoRootReal, fileQuery.parse(request.query).path);
    const builtin = await ast.diagnostics(document, settings.getView().rules);
    return [...builtin, ...(externalDiagnostics.get(fileKey(document.path)) ?? [])];
  });
  app.post('/api/checkers/run', async (request) => {
    const session = workspace(request);
    const revision = session.checkerRevision;
    if (session.checkerRun?.revision === revision) return session.checkerRun.result;
    const result = runExternalCheckers(session.repoRootReal, settings.getView().checkers).then((result) => {
      if (revision === session.checkerRevision) {
        const byFile = session.externalDiagnostics;
        byFile.clear();
        for (const diagnostic of result.diagnostics) {
          const key = fileKey(diagnostic.filePath);
          if (!byFile.has(key)) byFile.set(key, []);
          byFile.get(key)!.push(diagnostic);
        }
      }
      return result;
    }).finally(() => { if (session.checkerRun?.revision === revision) session.checkerRun = undefined; });
    session.checkerRun = { revision, result };
    return result;
  });
  app.get('/api/sidecar', async (request) => workspace(request).sidecar.view());
  app.post('/api/sidecar/import', async (request) => workspace(request).sidecar.import(request.body));
  app.delete('/api/sidecar', async (request) => workspace(request).sidecar.clear());
  app.get('/api/conventions', async (request) => readRepoConventions(workspace(request).repoRootReal));
  app.post('/api/context/slice', async (request, reply) => {
    const { explain } = workspace(request);
    const { path: filePath, startLine, endLine, includeCrossFile } = sliceInput.parse(request.body);
    const disconnect = abortOnDisconnect(request, reply);
    try { return await explain.sliceCode(filePath, startLine, endLine, includeCrossFile, disconnect.signal); }
    finally { disconnect.dispose(); }
  });
  app.get('/api/diff', async (request) => {
    const { repoRootReal } = workspace(request);
    const { path: filePath, mode, base, commit, ignoreWhitespace } = diffQuery.parse(request.query);
    const { diff, revisions } = await getFileDiffDetails(repoRootReal, filePath, mode, ignoreWhitespace === '1', mode === 'commit' ? commit : base);
    if (!diff.hunks.length || languageForPath(diff.path) === 'plain') return diff;
    const hasDeletions = diff.hunks.some(({ rows }) => rows.some(({ kind }) => kind === 'del'));
    const [after, before] = await Promise.all([
      revisions || mode === 'staged'
        ? readDiffRevision(repoRootReal, diff.path, [revisions?.[1] ?? ':0']) : tryReadSource(repoRootReal, diff.path),
      hasDeletions ? readDiffRevision(repoRootReal, diff.path,
        revisions ? [revisions[0]] : mode === 'staged' ? ['HEAD'] : [':0', ':2']) : undefined,
    ]);
    if ([after, before].some((source) => source && !source.isBinary && !source.tooLarge)) {
      diff.semanticRiskTags = await ast.diffTags(diff, after, before);
    }
    return diff;
  });
  app.get('/api/diff-files', async (request) => {
    const { repoRootReal } = workspace(request);
    const { mode, base, commit } = diffFilesQuery.parse(request.query);
    return { files: await getDiffFiles(repoRootReal, mode, mode === 'commit' ? commit : base) };
  });
  app.get('/api/disk-status', async (request) => getDiskStatus(workspace(request).repoRootReal));

  app.get('/api/settings', async () => settings.getView());
  app.post('/api/settings/test', async (request, reply) => {
    const provider = settings.resolveTestProvider(settingsTestSchema.parse(request.body));
    const disconnect = abortOnDisconnect(request, reply);
    try { return await ExplainService.testConnection(provider, ttftTimeoutMs, disconnect.signal); }
    finally { disconnect.dispose(); }
  });
  app.patch('/api/settings', async (request) => {
    const previous = settings.getView().checkers;
    const next = settings.update(request.body);
    if (active && JSON.stringify(previous) !== JSON.stringify(next.checkers)) {
      active.checkerRevision++;
      active.externalDiagnostics.clear();
    }
    return next;
  });
  app.post('/api/explain/selection', async (request, reply) => {
    const { explain } = workspace(request);
    const input = explainRequest.parse(request.body);
    const { signal, dispose } = abortOnDisconnect(request, reply);
    try {
      await explain.streamExplain(input, (event) => {
        if (signal.aborted) return;
        if (!reply.sent) {
          reply.hijack();
          reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
          });
        }
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      }, signal);
    } catch (error) {
      if (!reply.sent) throw error;
      request.log.error(error);
      if (!signal.aborted) reply.raw.write(`data: ${JSON.stringify({ type: 'error', message: 'Explanation failed' })}\n\n`);
    } finally {
      dispose();
      if (reply.sent && !signal.aborted) reply.raw.end();
    }
  });

  async function readSymbols(repoRootReal: string, filePath: string): Promise<AstSymbol[]> {
    const source = tryReadSource(repoRootReal, filePath);
    if (!source) return [];
    const flatten = (symbols: AstSymbol[]): AstSymbol[] => symbols.flatMap((symbol) =>
      [symbol, ...flatten(symbol.children ?? [])]);
    return flatten((await ast.parseFile(source)).symbols);
  }

  function symbolBodyHash(symbols: AstSymbol[], key: string) {
    const matches = symbols.filter(({ name, signatureHash }) => key === name || key === `${name}@${signatureHash}`);
    return matches.length === 1 ? matches[0]!.bodyHash : undefined;
  }

  app.get('/api/tags', async (request) => {
    const { repoRootReal, tags } = workspace(request);
    const symbols = new Map<string, Promise<AstSymbol[]>>();
    return Promise.all(tags.list((filePath) => tryReadSource(repoRootReal, filePath)?.contentHash).map(async (tag) => {
      if (tag.targetType !== 'symbol') return tag;
      const { filePath, symbol } = parseSymbolTarget(tag.targetKey);
      if (!symbols.has(filePath)) symbols.set(filePath, readSymbols(repoRootReal, filePath));
      return symbolBodyHash(await symbols.get(filePath)!, symbol) === tag.contentHash ? tag : { ...tag, stale: true };
    }));
  });
  app.put('/api/tags', async (request) => {
    const { repoRootReal, tags } = workspace(request);
    const tag = tagInputSchema.parse(request.body);
    if (tag.targetType === 'file') resolveSafeRepoPath(repoRootReal, tag.targetKey, true);
    if (tag.targetType === 'symbol') {
      const { filePath, symbol } = parseSymbolTarget(tag.targetKey);
      resolveSafeRepoPath(repoRootReal, filePath);
      const hash = symbolBodyHash(await readSymbols(repoRootReal, filePath), symbol);
      if (!hash) throw new RepoPathError('Symbol unavailable or ambiguous', 400);
      if (hash !== tag.contentHash) throw new RepoPathError('Symbol changed. Reload to tag it', 400);
    }
    return tags.put(tag);
  });
  app.delete('/api/tags', async (request, reply) => workspace(request).tags.delete(tagTargetSchema.parse(request.query))
    ? reply.code(204).send()
    : reply.code(404).send({ error: 'Tag not found' }));

  function readNotes({ repoRootReal, notes }: WorkspaceSession, filePath?: string) {
    const saved = notes.list(filePath);
    const byId = new Map(saved.map((note) => [note.id, note]));
    for (const file of new Set(saved.map((note) => note.filePath))) {
      const document = tryReadSource(repoRootReal, file);
      if (document) {
        for (const note of notes.reanchorNotes(file, sourceLines(document.content))) byId.set(note.id, note);
      }
    }
    return [...byId.values()];
  }

  app.get('/api/notes', async (request) => readNotes(workspace(request), noteQuery.parse(request.query).filePath));
  app.post('/api/notes', async (request, reply) => {
    const { repoRootReal, notes } = workspace(request);
    const note = noteInputSchema.parse(request.body);
    resolveSafeRepoPath(repoRootReal, note.filePath);
    return reply.code(201).send(notes.create(note));
  });
  app.patch('/api/notes/:id', async (request, reply) => {
    const { repoRootReal, notes } = workspace(request);
    const { id } = noteId.parse(request.params);
    const updates = notePatchSchema.parse(request.body);
    if (updates.filePath !== undefined) resolveSafeRepoPath(repoRootReal, updates.filePath);
    const note = notes.patch(id, updates);
    return note ?? reply.code(404).send({ error: 'Note not found' });
  });
  app.delete('/api/notes/:id', async (request, reply) => workspace(request).notes.delete(noteId.parse(request.params).id)
    ? reply.code(204).send()
    : reply.code(404).send({ error: 'Note not found' }));
  async function reviewPaths(repoRootReal: string, savedNotes: ReviewNote[], savedTags: OptionalTag[]) {
    const { workingStatusMap, stagedStatusMap } = await getGitOverview(repoRootReal);
    return new Set([...Object.keys(workingStatusMap), ...Object.keys(stagedStatusMap),
      ...savedNotes.map(({ filePath }) => filePath), ...savedTags.flatMap(({ targetType, targetKey }) =>
        targetType === 'file' ? [targetKey] : targetType === 'symbol' ? [parseSymbolTarget(targetKey).filePath] : [])]);
  }

  async function snapshotHash(repoRootReal: string, filePath: string) {
    try {
      const document = readNormalizedDocument(repoRootReal, filePath);
      if (!document.isBinary && !document.tooLarge) return document.contentHash;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(resolveSafeRepoPath(repoRootReal, filePath))) hash.update(chunk);
      return hash.digest('hex');
    } catch (error) {
      if (error instanceof RepoPathError || isMissingPath(error)) return '';
      throw error;
    }
  }

  app.get('/api/snapshot', async (request) => {
    const { repoRootReal, notes, snapshots, tags } = workspace(request);
    const snapshot = snapshots.read();
    const changedSinceExport: string[] = [];
    if (snapshot) {
      const paths = await reviewPaths(repoRootReal, notes.list(), tags.list());
      for (const filePath of new Set([...Object.keys(snapshot.files), ...paths])) {
        const hash = await snapshotHash(repoRootReal, filePath);
        if (hash !== (Object.hasOwn(snapshot.files, filePath) ? snapshot.files[filePath] : undefined)) {
          changedSinceExport.push(filePath);
        }
      }
      changedSinceExport.sort();
    }
    return { snapshot, changedSinceExport };
  });

  async function commitSnapshot({ repoRootReal, tags, snapshots }: WorkspaceSession, savedNotes: ReviewNote[]) {
    const hashes = new Map<string, string>();
    for (const filePath of await reviewPaths(repoRootReal, savedNotes, tags.list())) {
      hashes.set(filePath, await snapshotHash(repoRootReal, filePath));
    }
    snapshots.save(Object.fromEntries(hashes));
  }

  app.post('/api/snapshot/commit', async (request, reply) => {
    const session = workspace(request);
    const { path: expected } = fileQuery.partial().parse(request.body ?? {});
    if (expected && !sameWorkspace(expected, session.repoRootReal)) throw new RepoPathError('Workspace has changed', 409);
    await commitSnapshot(session, session.notes.list());
    return reply.code(204).send();
  });

  app.post('/api/notes/export', async (request) => {
    const session = workspace(request);
    const { ids, saveSnapshot, locale } = exportInput.parse(request.body ?? {});
    const selected = ids ? new Set(ids) : undefined;
    const savedNotes = readNotes(session);
    const prompt = exportNotesPrompt(session.repoRootReal, savedNotes.filter((note) => !selected || selected.has(note.id)), locale);
    if (saveSnapshot) await commitSnapshot(session, savedNotes);
    return { prompt };
  });

  return app;
}
