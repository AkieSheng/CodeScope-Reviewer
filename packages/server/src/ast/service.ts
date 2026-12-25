import { Worker } from 'node:worker_threads';
import type { Diagnostic, FileAst, FileDiff, NormalizedDocument, RuleId, SliceResponse } from '@codescope/shared';
import { sourceLines } from '@codescope/shared';
import { computeDiffRiskTags } from './diffTags.js';
import type { ParsedFile } from './diffTags.js';
import { extractSelectionSlice } from './extract.js';
import type { IndexFacts } from './extract.js';

const cacheSize = 64;
const parseLimit = 200;
const workerUrl = new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url);

function canParse(document: NormalizedDocument) {
  return document.language !== 'plain' && !document.isBinary && !document.tooLarge;
}

type Operation = { op: 'parseFile' | 'indexFile' } | { op: 'sliceSelection'; startLine: number; endLine: number } |
  { op: 'diagnostics'; rules: Record<RuleId, boolean> };
type WorkerReply<T> = { id: number; result: T } | { id: number; error: string };

export class AstService {
  private worker?: Worker;
  private parses = 0;
  private pending = 0;
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;
  private readonly cache = new Map<string, Promise<ParsedFile>>();

  constructor(private readonly timeoutMs = 15_000, private readonly url = workerUrl) {}

  async parseFile(document: NormalizedDocument): Promise<FileAst> {
    if (!canParse(document)) {
      return { path: document.path, language: document.language, contentHash: document.contentHash,
        symbols: [], folds: [], includes: [], identifiers: {} };
    }
    return (await this.parse(document)).ast;
  }

  async indexFile(document: NormalizedDocument): Promise<IndexFacts> {
    return canParse(document) ? this.request(document, { op: 'indexFile' }) : { symbols: [], imports: [], bindings: [] };
  }

  async diagnostics(document: NormalizedDocument, rules: Record<RuleId, boolean>): Promise<Diagnostic[]> {
    return canParse(document) && Object.values(rules).some(Boolean) ? this.request(document, { op: 'diagnostics', rules }) : [];
  }

  async sliceSelection(document: NormalizedDocument, startLine: number, endLine: number): Promise<SliceResponse> {
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
        startLine < 1 || endLine < startLine || endLine > document.lineCount || document.tooLarge || document.isBinary) {
      throw new RangeError('Selection is outside the readable source');
    }
    if (document.language === 'plain') {
      return extractSelectionSlice(document.path, document.language, undefined, sourceLines(document.content), startLine, endLine);
    }
    return this.request(document, { op: 'sliceSelection', startLine, endLine });
  }

  async diffTags(diff: FileDiff, after?: NormalizedDocument, before?: NormalizedDocument): Promise<string[]> {
    const [current, previous] = await Promise.all([
      after && canParse(after) ? this.parse(after) : undefined,
      before && canParse(before) ? this.parse(before) : undefined,
    ]);
    return computeDiffRiskTags(diff, current?.ast, after ? sourceLines(after.content) : [], current?.commentLines,
      previous && before ? { ...previous, lines: sourceLines(before.content) } : undefined);
  }

  close(): Promise<void> {
    return this.closing ??= this.queue.then(async () => {
      this.cache.clear();
      await this.retire();
    });
  }

  private parse(document: NormalizedDocument): Promise<ParsedFile> {
    if (this.closing) return Promise.reject(new Error('AST service is closed'));
    const key = `${document.path}\0${document.contentHash}`;
    let parsed = this.cache.get(key);
    if (parsed) {
      this.cache.delete(key);
    } else {
      parsed = this.request<ParsedFile>(document, { op: 'parseFile' });
      void parsed.catch(() => {
        if (this.cache.get(key) === parsed) this.cache.delete(key);
      });
    }
    this.cache.set(key, parsed);
    if (this.cache.size > cacheSize) this.cache.delete(this.cache.keys().next().value!);
    return parsed;
  }

  private async retire(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.parses = 0;
    if (worker) await worker.terminate();
  }

  private request<T>(document: NormalizedDocument, operation: Operation): Promise<T> {
    if (this.closing) return Promise.reject(new Error('AST service is closed'));
    this.pending++;
    const task = this.queue.then(async () => {
      try {
        const worker = this.worker ??= new Worker(this.url);
        const id = ++this.nextId;
        this.parses++;
        return await new Promise<T>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            worker.off('message', reply);
            worker.off('error', fail);
            worker.off('exit', exit);
          };
          const fail = (error: Error) => {
            cleanup();
            reject(error);
          };
          const reply = (message: WorkerReply<T>) => {
            if (message.id !== id) return;
            cleanup();
            if ('error' in message) reject(new Error(message.error));
            else resolve(message.result);
          };
          const exit = (code: number) => fail(new Error(`AST worker exited (${code})`));
          const timer = setTimeout(() => fail(new Error('AST worker request timed out')), this.timeoutMs);
          worker.on('message', reply);
          worker.once('error', fail);
          worker.once('exit', exit);
          const { path, language, content, contentHash } = document;
          try { worker.postMessage({ id, path, language, content, contentHash, ...operation }); }
          catch (error) { cleanup(); reject(error); }
        });
      } catch (error) {
        await this.retire();
        throw error;
      } finally {
        if (--this.pending === 0 && this.parses >= parseLimit) await this.retire();
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }
}
