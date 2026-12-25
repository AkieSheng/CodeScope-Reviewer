import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { normalizeBaseUrl } from '@codescope/shared';
import { z } from 'zod';
import { explainFindingSchema, explainStepSchema, explainSummarySchema } from './explain/parser.js';
import { isMissingPath } from './security.js';
import { userDataRoot, writeAtomic } from './storage.js';

const hashSchema = z.hash('sha256');
const indexSchema = z.array(z.object({ key: hashSchema, bytes: z.int().positive() }));
const valueSchema = z.strictObject({
  summary: explainSummarySchema, steps: z.array(explainStepSchema), model: z.string().min(1),
  findings: z.array(explainFindingSchema).optional(),
});
type CacheEntry = z.infer<typeof indexSchema>[number];
type CacheValue = z.infer<typeof valueSchema>;

export function hashExplainKey({ baseUrl, systemPrompt, userPrompt, model, temperature }: {
  baseUrl: string; systemPrompt: string; userPrompt: string; model: string; temperature?: number;
}): string {
  return createHash('sha256').update(JSON.stringify([normalizeBaseUrl(baseUrl), systemPrompt, userPrompt, model, temperature])).digest('hex');
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || isMissingPath(error)) return undefined;
    throw error;
  }
}

export class ExplainCache {
  private readonly dir: string;
  private readonly indexFile: string;
  private readonly maxBytes: number;

  constructor({ baseDir, cacheDir, maxBytes = 200 * 1024 * 1024 }: {
    baseDir?: string; cacheDir?: string; maxBytes?: number;
  } = {}) {
    this.dir = cacheDir ?? path.join(baseDir ?? userDataRoot(), 'explain-cache');
    this.indexFile = path.join(this.dir, 'index.json');
    this.maxBytes = maxBytes;
  }

  private readIndex(): CacheEntry[] {
    // Index order preserves recency even when multiple accesses share a timestamp.
    return indexSchema.safeParse(readJson(this.indexFile)).data ?? [];
  }

  get(key: string): CacheValue | undefined {
    const file = this.payloadFile(key);
    const entries = this.readIndex();
    const index = entries.findIndex((entry) => entry.key === key);
    if (index < 0) return undefined;
    const entry = entries[index]!;
    const value = valueSchema.safeParse(readJson(file)).data;
    entries.splice(index, 1);
    if (value) entries.push(entry);
    writeAtomic(this.indexFile, JSON.stringify(entries));
    if (!value) rmSync(file, { force: true });
    return value;
  }

  set(key: string, value: CacheValue): void {
    const file = this.payloadFile(key);
    const json = JSON.stringify(value);
    const bytes = Buffer.byteLength(json);
    const index = this.readIndex();
    const entries = index.filter((entry) => entry.key !== key);
    if (bytes > this.maxBytes) {
      if (entries.length === index.length) return;
      writeAtomic(this.indexFile, JSON.stringify(entries));
      rmSync(file, { force: true });
      return;
    }
    writeAtomic(file, json);
    entries.push({ key, bytes });
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    let evictCount = 0;
    while (total > this.maxBytes) total -= entries[evictCount++]!.bytes;
    writeAtomic(this.indexFile, JSON.stringify(entries.slice(evictCount)));
    for (const entry of entries.slice(0, evictCount)) rmSync(this.payloadFile(entry.key), { force: true });
  }

  private payloadFile(key: string): string {
    return path.join(this.dir, `${hashSchema.parse(key)}.json`);
  }
}
