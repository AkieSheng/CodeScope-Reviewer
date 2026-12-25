import { realpathSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { SidecarPackage } from '@codescope/shared';
import { z } from 'zod';
import { isMissingPath, normalizeRepoPath, RepoPathError, resolveDataPath } from './security.js';
import { workspaceDataDir, writeAtomic } from './storage.js';

const label = z.string().trim().min(1);
const file = label.transform((value, context) => {
  try { return normalizeRepoPath(value.replaceAll('\\', '/')); }
  catch (error) {
    if (!(error instanceof RepoPathError)) throw error;
    context.addIssue({ code: 'custom', message: error.message });
    return z.NEVER;
  }
});
const line = z.int().positive();
const risks = z.array(label).optional();
const location = z.strictObject({ file, startLine: line.optional(), endLine: line.optional() });
const ordered = ({ startLine, endLine }: { startLine?: number; endLine?: number }) =>
  endLine === undefined || (startLine !== undefined && endLine >= startLine);
const note = z.strictObject({ intent: label, tradeoffs: z.string().optional(), risks });
const symbolKey = label.transform((key, context) => {
  const separator = key.indexOf('::');
  const symbol = key.slice(separator + 2);
  const parsed = file.safeParse(key.slice(0, separator));
  if (separator >= 1 && symbol.trim() && parsed.success) {
    return `${parsed.data}::${symbol}`;
  }
  context.addIssue({ code: 'custom', message: 'Expected a repository-relative file::symbol key' });
  return z.NEVER;
});

export const sidecarSchema: z.ZodType<SidecarPackage> = z.strictObject({
  version: label, title: label, summary: z.string().optional(),
  groups: z.array(z.strictObject({
    id: label, title: label, rationale: z.string().optional(),
    items: z.array(location.extend({ symbol: label.optional(), note: z.string().optional() })
      .refine(ordered, { path: ['endLine'], message: 'Requires startLine and must be at least startLine' })),
  })).refine((groups) => new Set(groups.map(({ id }) => id)).size === groups.length, 'Group IDs must be unique'),
  symbols: z.record(symbolKey, note),
  ranges: z.array(z.strictObject({ file, startLine: line, endLine: line, intent: label, risks })
    .refine(ordered, { path: ['endLine'], message: 'Must be at least startLine' })).optional(),
});

const promptTemplate = [
  'Create a CodeScope Sidecar walkthrough for this repository. Return one JSON object only, with no Markdown.',
  'Use this shape (fields marked ? are optional, and ? is not part of the key):',
  '{ version: string, title: string, summary?: string,',
  '  groups: [{ id: string, title: string, rationale?: string, items: [{ file: string, symbol?: string, startLine?: number, endLine?: number, note?: string }] }],',
  '  symbols: { "path/to/file::symbol": { intent: string, tradeoffs?: string, risks?: string[] } },',
  '  ranges?: [{ file: string, startLine: number, endLine: number, intent: string, risks?: string[] }] }',
  'Use verified repo-relative paths with forward slashes, exact symbol names, unique group IDs, and 1-based inclusive line ranges. Give each group a review purpose and keep notes concise.',
].join('\n');

export class SidecarStore {
  private readonly file: string;
  private readonly source?: string;
  private active: SidecarPackage | null;

  constructor(private readonly repoRootReal: string, source?: string, dataDir = workspaceDataDir(repoRootReal)) {
    this.file = path.resolve(dataDir, 'sidecar.json');
    this.source = source && realpathSync(source);
    try {
      this.active = sidecarSchema.parse(JSON.parse(readFileSync(this.source ?? this.file, 'utf8').replace(/^\uFEFF/, '')));
    } catch (error) {
      if (this.source || !isMissingPath(error)) throw error;
      this.active = null;
    }
  }

  view() {
    return { sidecar: this.active, promptTemplate };
  }

  import(input: unknown) {
    const sidecar = sidecarSchema.parse(input);
    const file = this.writableFile();
    if (!file) throw new RepoPathError('Sidecar import would overwrite the launch file', 400);
    writeAtomic(file, JSON.stringify(sidecar, null, 2) + '\n');
    this.active = sidecar;
    return this.view();
  }

  clear() {
    const file = this.writableFile();
    if (file) rmSync(file, { force: true });
    this.active = null;
    return this.view();
  }

  private writableFile() {
    const file = path.join(resolveDataPath(path.dirname(this.file)), path.basename(this.file));
    if (this.source && !path.relative(this.source, file)) return undefined;
    const relative = path.relative(this.repoRootReal, file);
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      throw new RepoPathError('Sidecar UserData must be outside the repository', 403);
    }
    return file;
  }
}
