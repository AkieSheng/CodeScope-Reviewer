import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { languageForPath } from '@codescope/shared';
import type { ExportSnapshot, OptionalTag, ReviewNote } from '@codescope/shared';
import { z } from 'zod';
import { sourceLines } from '@codescope/shared';
import { readNormalizedDocument } from './document.js';
import { RepoPathError, isMissingPath, normalizeRepoPath } from './security.js';

export const tagTargetSchema = z.strictObject({
  targetType: z.enum(['commit', 'file', 'symbol']),
  targetKey: z.string().min(1),
});

export const tagInputSchema = tagTargetSchema.extend({
  label: z.string().trim().min(1),
  contentHash: z.string(),
});

function isCanonicalFilePath(filePath: string): boolean {
  try {
    return normalizeRepoPath(filePath) === filePath;
  } catch (error) {
    if (error instanceof RepoPathError) return false;
    throw error;
  }
}

const storedTagsSchema = z.array(tagInputSchema.extend({ updatedAt: z.iso.datetime() })
  .refine((tag) => {
    try { return tagKey(tag) === tag.targetKey; }
    catch (error) {
      if (error instanceof RepoPathError) return false;
      throw error;
    }
  }));

const noteFields = z.strictObject({
  filePath: z.string().min(1),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  symbolName: z.string().optional(),
  tag: z.string(),
  comment: z.string(),
  snippet: z.string(),
  contextHash: z.string(),
  status: z.enum(['open', 'verify', 'resolved']),
});

const validLineRange = ({ startLine, endLine }: Pick<ReviewNote, 'startLine' | 'endLine'>) => endLine >= startLine;
const lineRangeError = { message: 'endLine must be at or after startLine', path: ['endLine'] };

export const noteInputSchema = noteFields.extend({ status: noteFields.shape.status.default('open') })
  .refine(validLineRange, lineRangeError);
export const notePatchSchema = noteFields.partial();

const storedNoteSchema = noteFields.extend({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).refine(validLineRange, lineRangeError)
  .refine((note) => isCanonicalFilePath(note.filePath), { path: ['filePath'], message: 'Invalid repository file path' });
const storedNotesSchema = z.array(storedNoteSchema);

type TagTarget = z.infer<typeof tagTargetSchema>;
type TagInput = z.infer<typeof tagInputSchema>;
type NoteInput = z.input<typeof noteInputSchema>;
type NotePatch = z.infer<typeof notePatchSchema>;

export function userDataRoot(): string {
  const userData = process.platform === 'win32' ? process.env.LOCALAPPDATA ?? os.homedir() : os.homedir();
  return path.join(userData, 'codescope');
}

export function workspaceDataDir(repoRootReal: string, baseDir = userDataRoot()): string {
  const windows = process.platform === 'win32';
  const identity = windows ? repoRootReal.toLowerCase() : repoRootReal;
  const repoHash = createHash('sha256').update(identity).digest('hex');
  return path.join(baseDir, 'workspaces', repoHash);
}

function readRecords<T>(file: string, schema: z.ZodType<T[]>): T[] {
  let json: string;
  try {
    json = readFileSync(file, 'utf8');
  } catch (error) {
    if (isMissingPath(error)) return [];
    throw error;
  }
  try {
    return schema.parse(JSON.parse(json));
  } catch (error) {
    throw new Error(`Invalid CodeScope data in ${path.basename(file)}`, { cause: error });
  }
}

export function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temporary, file);
        break;
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt >= 5) throw error;
        Atomics.wait(wait, 0, 0, 15 * (attempt + 1));
      }
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function writeRecords(file: string, records: unknown[]): void {
  writeAtomic(file, JSON.stringify(records, null, 2) + '\n');
}

function tagKey(target: TagTarget): string {
  if (target.targetType === 'file') return normalizeRepoPath(target.targetKey);
  if (target.targetType !== 'symbol') return target.targetKey;
  const { filePath, symbol } = parseSymbolTarget(target.targetKey);
  return `${filePath}::${symbol}`;
}

export function parseSymbolTarget(key: string) {
  const separator = key.indexOf('::');
  const symbol = key.slice(separator + 2);
  if (separator <= 0 || !symbol.trim() || symbol.includes('\0')) throw new RepoPathError('Invalid symbol tag key', 400);
  return { filePath: normalizeRepoPath(key.slice(0, separator)), symbol };
}

export class TagStore {
  private readonly file: string;

  constructor(repoRootReal: string, dataDir = workspaceDataDir(repoRootReal)) {
    this.file = path.join(dataDir, 'tags.json');
  }

  list(currentHash?: (filePath: string) => string | undefined): OptionalTag[] {
    return readRecords(this.file, storedTagsSchema).map((tag) => {
      const hash = tag.targetType === 'file' ? currentHash?.(tag.targetKey) : undefined;
      return hash !== undefined && hash !== tag.contentHash ? { ...tag, stale: true } : tag;
    });
  }

  put(input: TagInput): OptionalTag {
    const tag: OptionalTag = { ...input, targetKey: tagKey(input), updatedAt: new Date().toISOString() };
    const tags = this.list();
    const index = tags.findIndex(({ targetType, targetKey }) => targetType === tag.targetType && targetKey === tag.targetKey);
    if (index < 0) tags.push(tag);
    else tags[index] = tag;
    writeRecords(this.file, tags);
    return tag;
  }

  delete(target: TagTarget): boolean {
    const key = tagKey(target);
    const tags = this.list();
    const remaining = tags.filter(({ targetType, targetKey }) => targetType !== target.targetType || targetKey !== key);
    if (remaining.length === tags.length) return false;
    writeRecords(this.file, remaining);
    return true;
  }
}

export class NoteStore {
  private readonly file: string;

  constructor(repoRootReal: string, dataDir = workspaceDataDir(repoRootReal)) {
    this.file = path.join(dataDir, 'notes.json');
  }

  list(filePath?: string): ReviewNote[] {
    const notes = readRecords(this.file, storedNotesSchema);
    if (filePath === undefined) return notes;
    const key = normalizeRepoPath(filePath);
    return notes.filter((note) => note.filePath === key);
  }

  create(input: NoteInput): ReviewNote {
    const timestamp = new Date().toISOString();
    const note: ReviewNote = {
      ...noteInputSchema.parse(input), filePath: normalizeRepoPath(input.filePath),
      id: randomUUID(), createdAt: timestamp, updatedAt: timestamp,
    };
    writeRecords(this.file, [...this.list(), note]);
    return note;
  }

  patch(id: string, updates: NotePatch): ReviewNote | undefined {
    const notes = this.list();
    const index = notes.findIndex((note) => note.id === id);
    if (index < 0) return undefined;
    const filePath = updates.filePath === undefined ? notes[index]!.filePath : normalizeRepoPath(updates.filePath);
    const note = storedNoteSchema.parse({ ...notes[index], ...updates, filePath, updatedAt: new Date().toISOString() });
    notes[index] = note;
    writeRecords(this.file, notes);
    return note;
  }

  delete(id: string): boolean {
    const notes = this.list();
    const remaining = notes.filter((note) => note.id !== id);
    if (remaining.length === notes.length) return false;
    writeRecords(this.file, remaining);
    return true;
  }

  reanchorNotes(filePath: string, lines: readonly string[]): ReviewNote[] {
    const key = normalizeRepoPath(filePath);
    const notes = this.list();
    let changed = false;
    for (const [index, note] of notes.entries()) {
      if (note.filePath !== key) continue;
      const snippet = note.snippet.replace(/\r\n?/g, '\n').split('\n');
      const original = note.startLine - 1;
      const matches = (offset: number) => snippet.every((text, row) => text === lines[offset + row]);
      let anchor = matches(original) ? original : -1;
      if (anchor < 0) {
        for (let offset = 0; offset + snippet.length <= lines.length; offset++) {
          const closer = anchor < 0 || Math.abs(offset - original) < Math.abs(anchor - original);
          if (closer && matches(offset)) anchor = offset;
        }
      }

      const startLine = anchor < 0 ? note.startLine : anchor + 1;
      const endLine = anchor < 0 ? note.endLine : anchor + snippet.length;
      const status = anchor < 0 && note.status === 'open' ? 'verify' : note.status;
      if (startLine === note.startLine && endLine === note.endLine && status === note.status) continue;
      notes[index] = { ...note, startLine, endLine, status, updatedAt: new Date().toISOString() };
      changed = true;
    }
    if (changed) writeRecords(this.file, notes);
    return notes.filter((note) => note.filePath === key);
  }
}

const snapshotSchema = z.strictObject({ createdAt: z.iso.datetime(), files: z.record(
  z.string().refine(isCanonicalFilePath), z.string(),
) });

export class SnapshotStore {
  private readonly file: string;

  constructor(repoRootReal: string, dataDir = workspaceDataDir(repoRootReal)) {
    this.file = path.join(dataDir, 'snapshot.json');
  }

  read(): ExportSnapshot | null {
    try {
      return snapshotSchema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch (error) {
      if (isMissingPath(error)) return null;
      throw error;
    }
  }

  save(files: ExportSnapshot['files']): void {
    const snapshot: ExportSnapshot = { createdAt: new Date().toISOString(), files };
    writeAtomic(this.file, JSON.stringify(snapshot, null, 2) + '\n');
  }
}

export function tryReadSource(repoRootReal: string, filePath: string) {
  try {
    const document = readNormalizedDocument(repoRootReal, filePath);
    return document.tooLarge || document.isBinary ? undefined : document;
  } catch (error) {
    if (error instanceof RepoPathError || isMissingPath(error)) return undefined;
    throw error;
  }
}

export function exportNotesPrompt(repoRootReal: string, notes: readonly ReviewNote[], locale: 'zh' | 'en' = 'en'): string {
  const sections = [locale === 'zh' ? '# 代码审阅批注' : '# Code review notes'];
  const sources = new Map<string, string[]>();
  for (const note of notes) {
    if (note.status === 'resolved') continue;
    let lines = sources.get(note.filePath);
    if (!lines) {
      lines = sourceLines(tryReadSource(repoRootReal, note.filePath)?.content ?? '');
      sources.set(note.filePath, lines);
    }
    const start = Math.max(0, note.startLine - 3);
    const context = lines.slice(start, note.endLine + 2).join('\n') || note.snippet;
    const fence = '`'.repeat(context.match(/`+/g)?.reduce((max, run) => Math.max(max, run.length + 1), 3) ?? 3);
    const lang = languageForPath(note.filePath);
    const fenceLang = lang === 'plain' ? '' : lang;
    const heading = note.tag
      ? `## [${note.tag}] ${note.filePath}:${note.startLine}-${note.endLine}`
      : `## ${note.filePath}:${note.startLine}-${note.endLine}`;
    const details = [
      heading,
      note.symbolName ? `${locale === 'zh' ? '符号' : 'Symbol'} **${note.symbolName}**` : undefined,
      note.comment,
      `${fence}${fenceLang}\n${context}\n${fence}`,
    ];
    sections.push(details.filter((detail) => detail !== undefined).join('\n\n'));
  }
  return sections.join('\n\n') + '\n';
}
