import { stat } from 'node:fs/promises';
import { posix as path } from 'node:path';
import { sourceLines } from '@codescope/shared';
import type {
  EgoGraph, EgoGraphEdge, EgoGraphKind, EgoGraphNode, Language, RepoFileEntry, SymbolMatch, SymbolRelation, SymbolRelations,
} from '@codescope/shared';
import { maxDocumentSize, readNormalizedDocument } from '../document.js';
import { getGitOverview, listRepoFiles } from '../git.js';
import { isMissingPath, RepoPathError, resolveSafeRepoPath } from '../security.js';
import { tryReadSource } from '../storage.js';
import { bindingAt, isTypeKind, typeNames } from './extract.js';
import type { IndexedSymbol, IndexFacts } from './extract.js';
import { AstService } from './service.js';

interface IndexedFile extends Omit<IndexFacts, 'symbols'> {
  fingerprint: string;
  hash: string;
  language: Language;
}

interface SymbolRef {
  id: string;
  filePath: string;
  symbol: IndexedSymbol;
}

interface GraphOptions {
  kind: EgoGraphKind;
  filePath: string;
  symbolName?: string;
  line?: number;
  depth?: number;
  skipUp?: number;
  skipDown?: number;
  changedFiles: ReadonlySet<string>;
}

const cap = 24;
const isCallable = ({ kind }: IndexedSymbol) => kind === 'function' || kind === 'method';
const isType = ({ kind }: IndexedSymbol) => isTypeKind(kind);
const isValue = ({ kind }: Pick<SymbolRelations, 'kind'>) => kind === 'field' || kind === 'uniform' || kind === 'buffer';
const qualifiedName = ({ name, owner }: IndexedSymbol) => owner ? `${owner}::${name}` : name;
type SymbolSelection = { filePath: string; name: string; line?: number; kind?: SymbolRelations['kind'] };

const scriptExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function resolveImports(filePath: string, file: IndexedFile, files: ReadonlySet<string>, suffixes: ReadonlyMap<string, string | null>) {
  const folder = path.dirname(filePath);
  const resolved = new Set<string>();
  for (const specifier of file.imports) {
    if (path.isAbsolute(specifier) || /^[a-z]:[/\\]/i.test(specifier)) continue;
    let candidates: string[];
    if (file.language === 'python') {
      const prefix = /^\.+/.exec(specifier)?.[0].length ?? 0;
      const module = specifier.slice(prefix).replaceAll('.', '/');
      const base = prefix ? path.join(folder, '../'.repeat(prefix - 1), module) : module;
      candidates = [`${base}.py`, `${base}.pyi`, path.join(base, '__init__.py'), path.join(base, '__init__.pyi')];
    } else if (file.language === 'cpp' || file.language === 'glsl') {
      candidates = [path.join(folder, specifier), path.normalize(specifier), suffixes.get(specifier) ?? ''];
    } else {
      const base = specifier.startsWith('.') ? path.join(folder, specifier) : path.normalize(specifier);
      const stem = base.replace(/\.(?:jsx?|mjs|cjs)$/, '');
      candidates = [base, ...scriptExtensions.map((ext) => stem + ext), ...scriptExtensions.map((ext) => `${base}/index${ext}`)];
    }
    const target = candidates.find((candidate) => candidate !== filePath && files.has(candidate));
    if (target) resolved.add(target);
  }
  return resolved;
}

export class RepoSymbolIndex {
  private readonly ast = new AstService();
  private readonly files = new Map<string, IndexedFile>();
  private readonly byName = new Map<string, SymbolRef[]>();
  private readonly byFile = new Map<string, SymbolRef[]>();
  private readonly byId = new Map<string, SymbolRef>();
  private dependencies = new Map<string, Set<string>>();
  private graphCache = new Map<EgoGraphKind, ReturnType<RepoSymbolIndex['relations']>>();
  private scan?: Promise<void>;
  private pending?: { entries?: RepoFileEntry[]; changed?: ReadonlySet<string> };
  private refreshedAt = -Infinity;
  private closed = false;

  constructor(private readonly root: string) {}

  refresh(entries?: RepoFileEntry[], changed?: ReadonlySet<string>, force = false): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.scan) {
      if (force || entries) this.pending = { entries, changed };
      return this.scan;
    }
    if (!force && performance.now() - this.refreshedAt < 5_000) return Promise.resolve();
    this.scan = this.scanFiles({ entries, changed }).finally(() => { this.scan = undefined; });
    return this.scan;
  }

  private async scanFiles(next: NonNullable<RepoSymbolIndex['pending']>) {
    while (!this.closed) {
      try {
        await this.update(next.entries, next.changed);
        this.refreshedAt = performance.now();
      } catch (error) {
        if (!this.pending) throw error;
        console.warn('Could not refresh symbol index', error);
      }
      if (!this.pending) return;
      next = this.pending;
      this.pending = undefined;
    }
  }

  async close() {
    this.closed = true;
    await this.scan?.catch(() => {});
    await this.ast.close();
  }

  private async update(entries?: RepoFileEntry[], changed?: ReadonlySet<string>) {
    if (!entries || !changed) {
      const overview = await getGitOverview(this.root);
      entries = await listRepoFiles(this.root, overview.isGitRepo);
      changed = new Set([...Object.keys(overview.workingStatusMap), ...Object.keys(overview.stagedStatusMap)]);
    }
    const paths = entries.filter(({ language }) => language !== 'plain').map(({ relPath }) => relPath)
      .sort((a, b) => Number(changed.has(b)) - Number(changed.has(a)) || a.localeCompare(b));
    const included = new Set(paths);
    let dirty = false;
    for (const filePath of this.files.keys()) if (!included.has(filePath)) dirty = this.removeFile(filePath) || dirty;
    try {
      for (const filePath of paths) {
        if (this.closed) return;
        try {
          dirty = await this.updateFile(filePath) || dirty;
        } catch (error) {
          if (!(error instanceof RepoPathError) && !isMissingPath(error) &&
            !(error instanceof Error && 'code' in error && ['EACCES', 'EPERM'].includes(String(error.code)))) throw error;
          dirty = this.removeFile(filePath) || dirty;
        }
      }
    } finally { if (dirty && !this.closed) this.link(); }
  }

  private async updateFile(filePath: string) {
    const real = resolveSafeRepoPath(this.root, filePath);
    const info = await stat(real, { bigint: true });
    if (!info.isFile() || info.size > maxDocumentSize) return this.removeFile(filePath);
    const fingerprint = `${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    const previous = this.files.get(filePath);
    if (previous?.fingerprint === fingerprint) return false;
    const document = readNormalizedDocument(this.root, filePath);
    if (document.isBinary || document.tooLarge) return this.removeFile(filePath);
    if (previous?.hash === document.contentHash) {
      previous.fingerprint = fingerprint;
      return false;
    }
    const { symbols, ...facts } = await this.ast.indexFile(document);
    this.removeFile(filePath);
    this.files.set(filePath, { ...facts, fingerprint, hash: document.contentHash, language: document.language });
    const refs = symbols.map((symbol, index) => {
      const ref = { id: JSON.stringify([filePath, symbol.startLine, index]), filePath, symbol };
      this.byId.set(ref.id, ref);
      const named = this.byName.get(symbol.name) ?? [];
      if (!named.length) this.byName.set(symbol.name, named);
      named.push(ref);
      return ref;
    });
    this.byFile.set(filePath, refs);
    return true;
  }

  private removeFile(filePath: string) {
    const refs = this.byFile.get(filePath) ?? [];
    for (const { id } of refs) this.byId.delete(id);
    for (const name of new Set(refs.map(({ symbol }) => symbol.name))) {
      const named = this.byName.get(name)!.filter((ref) => ref.filePath !== filePath);
      if (named.length) this.byName.set(name, named);
      else this.byName.delete(name);
    }
    this.byFile.delete(filePath);
    return this.files.delete(filePath);
  }

  private link() {
    const paths = [...this.files.keys()].sort();
    const known = new Set(paths);
    const suffixes = new Map<string, string | null>();
    this.dependencies = new Map();
    this.graphCache.clear();
    for (const filePath of paths) {
      const parts = filePath.split('/');
      for (let i = 1; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/');
        suffixes.set(suffix, suffixes.has(suffix) ? null : filePath);
      }
    }
    for (const filePath of paths) this.dependencies.set(filePath, resolveImports(filePath, this.files.get(filePath)!, known, suffixes));
  }

  async lookupDefinition(name: string, fromFile: string): Promise<SymbolMatch[]> {
    await this.refresh();
    return this.matches(name, fromFile);
  }

  private matches(name: string, fromFile: string, filter: (symbol: IndexedSymbol) => boolean = () => true): SymbolMatch[] {
    const imports = this.dependencies.get(fromFile);
    const priority = (ref: SymbolRef) => ref.filePath === fromFile ? 0 : imports?.has(ref.filePath) ? 1 : 2;
    const sources = new Map<string, string[]>();
    return (this.byName.get(name) ?? []).filter(({ symbol }) => filter(symbol)).sort((a, b) => priority(a) - priority(b) ||
      Number(!!b.symbol.definition) - Number(!!a.symbol.definition) || a.filePath.localeCompare(b.filePath)).map(({ filePath, symbol }) => {
      const { name, kind, signature, startLine, endLine } = symbol;
      if (!sources.has(filePath)) sources.set(filePath, sourceLines(this.source(filePath) ?? ''));
      const snippet = sources.get(filePath)!.slice(startLine - 1, Math.min(endLine, startLine + 11)).join('\n').slice(0, 6_000) || signature;
      return { filePath, name, kind, signature, startLine, endLine, snippet, confidence: filePath === fromFile ? 'exact' : 'candidate' };
    });
  }

  private source(filePath: string) {
    const document = tryReadSource(this.root, filePath);
    return document?.contentHash === this.files.get(filePath)?.hash ? document?.content : undefined;
  }

  private targets(name: string, from: string, filter: (symbol: IndexedSymbol) => boolean) {
    const refs = (this.byName.get(name) ?? []).filter(({ symbol }) => filter(symbol));
    const definitions = refs.filter(({ symbol }) => symbol.definition);
    const local = refs.filter(({ filePath }) => filePath === from);
    const imports = this.dependencies.get(from);
    const direct = refs.filter(({ filePath }) => imports?.has(filePath));
    const localDefinitions = local.filter(({ symbol }) => symbol.definition);
    if (localDefinitions.length) return localDefinitions;
    if (direct.length) return direct.some(({ symbol }) => symbol.definition) ? direct.filter(({ symbol }) => symbol.definition) : direct;
    if (definitions.length === 1) return definitions;
    if (local.length) return local;
    return refs.length === 1 ? refs : [];
  }

  private memberTargets(name: string, filePath: string, receiverType?: string) {
    if (!receiverType) return this.targets(name, filePath, isValue);
    const receiver = receiverType.replace(/<.*>/g, '');
    const owners = new Set(typeNames(receiver));
    return this.targets(name, filePath, (symbol) => isValue(symbol) && !!symbol.owner &&
      (symbol.owner === receiver || owners.has(symbol.owner.split('::').at(-1)!)));
  }

  private selectSymbol({ filePath, name, line, kind }: SymbolSelection) {
    const refs = this.byFile.get(filePath) ?? [];
    const named = refs.filter(({ symbol }) => symbol.name === name && (!kind || symbol.kind === kind));
    const exact = named.find(({ symbol }) => symbol.startLine === line);
    if (exact) return { ref: exact };
    const enclosing = line === undefined ? undefined : refs.findLast(({ symbol }) =>
      isCallable(symbol) && symbol.startLine <= line && line <= symbol.endLine);
    if (line !== undefined && (!kind || kind === 'parameter')) {
      const local = bindingAt(enclosing?.symbol.bindings ?? [], name, line);
      const binding = local ?? (kind ? undefined : bindingAt(this.files.get(filePath)?.bindings ?? [], name, line));
      if (binding) return { binding, enclosing: local ? enclosing : undefined };
    }
    const members = enclosing?.symbol.members?.filter((member) => member.name === name) ?? [];
    const member = !kind || isValue({ kind }) ? members.flatMap(({ receiverType }) =>
      this.memberTargets(name, filePath, receiverType)).find(Boolean) : undefined;
    const filter = (symbol: IndexedSymbol) => kind ? symbol.kind === kind : isCallable(symbol) || isType(symbol) || isValue(symbol);
    return { ref: member ?? named.find(({ symbol }) => symbol.definition) ?? named[0] ?? this.targets(name, filePath, filter)[0] };
  }

  private selectedRelations(selection: SymbolSelection, graph: ReturnType<RepoSymbolIndex['relations']>) {
    const { ref, binding, enclosing } = this.selectSymbol(selection);
    const declaredType = binding?.type ?? ref?.symbol.valueType;
    const names = declaredType ? [...new Set(typeNames(declaredType))] : [];
    return { ref, binding, declaredType, upstream: ref ? [...graph.up.get(ref.id) ?? []] :
      binding?.used && enclosing ? [enclosing.id] : [], downstream: ref ? [...graph.down.get(ref.id) ?? []] :
      names.flatMap((name) => this.targets(name, selection.filePath, isType).map(({ id }) => id)), names };
  }

  async getRelations(selection: SymbolSelection): Promise<SymbolRelations> {
    await this.refresh();
    const { ref, binding, declaredType, upstream, downstream, names } = this.selectedRelations(selection, this.graph('calls'));
    const relation = (id: string): SymbolRelation => {
      const { filePath, symbol } = this.byId.get(id)!;
      return { filePath, name: symbol.name, kind: symbol.kind, line: symbol.startLine, signature: symbol.signature };
    };
    return { target: selection.name, kind: binding?.parameter ? 'parameter' : ref?.symbol.kind, declaredType,
      typeMatches: declaredType ? names.flatMap((name) => this.matches(name, selection.filePath, isType)) :
        this.matches(selection.name, selection.filePath, isType), usedBy: upstream.map(relation), uses: downstream.map(relation) };
  }

  async findCrossFileCallees(calls: string[], fromFile: string, existingNames: ReadonlySet<string>, signal?: AbortSignal) {
    if (!calls.some((name) => !existingNames.has(name))) return [];
    if (!this.scan) {
      const refresh = this.refresh();
      if (!this.files.size) await refresh.catch((error) => console.warn('Could not refresh symbol index', error));
      else void refresh.catch((error) => console.warn('Could not refresh symbol index', error));
    }
    const sources = new Map<string, string | undefined>();
    return [...new Set(calls)].filter((name) => !existingNames.has(name)).flatMap((name) => {
      if (signal?.aborted) return [];
      const targets = this.targets(name, fromFile, isCallable).filter(({ filePath }) => filePath !== fromFile);
      if (targets.length !== 1) return [];
      const [{ filePath, symbol }] = targets as [SymbolRef];
      const location = `${filePath}:${symbol.startLine}`;
      if (symbol.bodyRange && !sources.has(filePath)) sources.set(filePath, this.source(filePath));
      const source = sources.get(filePath);
      const body = symbol.bodyRange && source !== undefined ? (symbol.declarationPrefix ?? '') + source.slice(...symbol.bodyRange) : symbol.signature;
      return [{ name, signature: `${location}\n${symbol.signature}`,
        code: `${location}\n${body}` }];
    });
  }

  private relations(kind: EgoGraphKind) {
    const nodes = new Map<string, Omit<EgoGraphNode, 'role'>>();
    const up = new Map<string, Set<string>>();
    const down = new Map<string, Set<string>>();
    function connect(source: string, target: string) {
      if (source === target) return;
      if (!down.has(source)) down.set(source, new Set());
      if (!up.has(target)) up.set(target, new Set());
      down.get(source)!.add(target);
      up.get(target)!.add(source);
    }
    if (kind === 'files') {
      for (const [filePath, imports] of this.dependencies) {
        nodes.set(filePath, { id: filePath, label: path.basename(filePath), kind: 'file', filePath, line: 1 });
        for (const target of imports) connect(filePath, target);
      }
    } else {
      for (const file of this.dependencies.keys()) for (const { id, filePath, symbol } of this.byFile.get(file) ?? []) {
        nodes.set(id, { id, label: symbol.name, kind: symbol.kind, filePath, line: symbol.startLine });
        const owner = symbol.kind === 'method' ? symbol.owner?.replace(/<.*>/g, '') : undefined;
        const isOwner = (candidate: IndexedSymbol) => isType(candidate) && !!owner &&
          (qualifiedName(candidate) === owner || !owner.includes('::') && candidate.name === owner);
        if (kind === 'calls') for (const name of symbol.calls) {
          for (const ref of this.targets(name, filePath, isCallable)) connect(id, ref.id);
        }
        for (const name of symbol.types) {
          for (const ref of this.targets(name, filePath, (candidate) => isType(candidate) && !isOwner(candidate))) connect(id, ref.id);
        }
        for (const { name, receiverType } of symbol.members ?? []) {
          for (const ref of this.memberTargets(name, filePath, receiverType)) connect(id, ref.id);
        }
        if (owner) {
          for (const ref of this.targets(owner.split('::').at(-1)!, filePath, isOwner)) connect(ref.id, id);
        }
      }
    }
    return { nodes, up, down };
  }

  private graph(kind: EgoGraphKind) {
    const graph = this.graphCache.get(kind) ?? this.relations(kind);
    this.graphCache.set(kind, graph);
    return graph;
  }

  async buildEgoGraph({ kind, filePath, symbolName, line, depth = 1, skipUp = 0, skipDown = 0, changedFiles }: GraphOptions): Promise<EgoGraph> {
    await this.refresh();
    const graph = this.graph(kind);
    const selection = kind !== 'files' && symbolName ? this.selectedRelations({ filePath, name: symbolName, line }, graph) : undefined;
    const relevant = !selection && kind !== 'files' ? (this.byFile.get(filePath) ?? [])
      .filter(({ symbol }) => kind === 'calls' ? isCallable(symbol) : isType(symbol)) : [];
    const focus = selection?.ref ?? relevant.find(({ symbol }) => symbol.startLine === line) ??
      relevant.find(({ symbol }) => symbol.definition) ?? relevant[0];
    const focusId = kind === 'files' ? filePath : focus?.id ?? filePath;
    const upstreamOf = (id: string) => id === focusId && selection ? selection.upstream : [...graph.up.get(id) ?? []];
    const downstreamOf = (id: string) => id === focusId && selection ? selection.downstream :
      [...graph.down.get(id) ?? [], ...(!focus && selection?.upstream.includes(id) ? [focusId] : [])];
    const visible = new Map<string, EgoGraphNode['role']>([[focusId, 'focus']]);
    const frontiers = [
      { links: upstreamOf, role: 'upstream' as const, skip: skipUp, seen: new Set([focusId]), level: [focusId] },
      { links: downstreamOf, role: 'downstream' as const, skip: skipDown, seen: new Set([focusId]), level: [focusId] },
    ];
    let truncated = false;
    for (let hop = 0; hop < Math.max(1, Math.min(depth, 2)); hop++) {
      const next = frontiers.map(({ links, seen, level, skip }) => [...new Set(level.flatMap(links))]
        .slice(hop === 0 ? skip : 0).filter((id) => !seen.has(id)));
      frontiers.forEach((frontier) => { frontier.level = []; });
      for (let i = 0; i < Math.max(...next.map(({ length }) => length)); i++) {
        for (const [direction, frontier] of frontiers.entries()) {
          const id = next[direction]?.[i];
          if (!id) continue;
          if (!visible.has(id)) {
            if (visible.size >= cap) { truncated = true; continue; }
            visible.set(id, frontier.role);
          }
          frontier.seen.add(id);
          frontier.level.push(id);
        }
      }
    }
    const nodes: EgoGraphNode[] = [];
    const edges: EgoGraphEdge[] = [];
    for (const [id, role] of visible) {
      const node = graph.nodes.get(id) ?? { id, label: symbolName ?? path.basename(filePath),
        kind: selection?.binding?.parameter ? 'parameter' : selection ? 'identifier' : 'file', filePath, line: line ?? 1 };
      const upstream = upstreamOf(id);
      const downstream = downstreamOf(id);
      const moreUp = upstream.slice(role === 'focus' ? skipUp : 0).filter((target) => !visible.has(target)).length;
      const moreDown = downstream.slice(role === 'focus' ? skipDown : 0).filter((target) => !visible.has(target)).length;
      nodes.push({ ...node, role, ...(moreUp > 0 && { moreUp }), ...(moreDown > 0 && { moreDown }),
        ...(changedFiles.has(node.filePath) && { changed: true }),
        ...(downstream.some((target) => changedFiles.has(graph.nodes.get(target)?.filePath ?? filePath)) && { impacted: true }) });
      for (const target of downstream) if (visible.has(target)) edges.push({ id: JSON.stringify([id, target]), source: id, target });
    }
    const nextSkip = (links: string[], skip: number) => {
      const index = links.findIndex((id, index) => index >= skip && !visible.has(id));
      return index < 0 ? undefined : index;
    };
    return { kind, focusId, nodes, edges, nextSkipUp: nextSkip(upstreamOf(focusId), skipUp),
      nextSkipDown: nextSkip(downstreamOf(focusId), skipDown), ...(truncated && { truncated: true }) };
  }
}
