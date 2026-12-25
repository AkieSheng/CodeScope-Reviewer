import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isLoopbackUrl, normalizeBaseUrl, ruleIds } from '@codescope/shared';
import type { RuleId, SettingsView } from '@codescope/shared';
import { z } from 'zod';
import { checkerSchema } from './checkers.js';
import { isMissingPath, RepoPathError } from './security.js';
import { userDataRoot, writeAtomic } from './storage.js';

const baseUrlSchema = z.string().trim().url().refine((value) => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
    !value.includes('?') && !value.includes('#');
}, { message: 'Expected an HTTP(S) base URL without credentials, query, or fragment' }).transform(normalizeBaseUrl);
const proxyUrlSchema = z.string().trim().refine((value) => !value || /^https?:$/.test(URL.parse(value)?.protocol ?? ''),
  'Expected an HTTP(S) proxy URL or an empty value').optional();

const ruleSchema = z.partialRecord(z.enum(ruleIds), z.boolean());
const defaultRules = Object.fromEntries(ruleIds.map((id) => [id, true])) as Record<RuleId, boolean>;
const apiKeySchema = z.string().trim().regex(/^[!-~]*$/).optional();
export const settingsTestSchema = z.strictObject({
  baseUrl: baseUrlSchema, model: z.string().trim().min(1), apiKey: apiKeySchema, localOnly: z.boolean(),
  proxyUrl: proxyUrlSchema, tier: z.enum(['fast', 'deep']).optional(),
});
const settingsSchema = z.strictObject({
  baseUrl: baseUrlSchema,
  fastModel: z.string().trim().min(1),
  deepModel: z.string().trim().min(1),
  apiKey: apiKeySchema,
  proxyUrl: proxyUrlSchema,
  ideProtocol: z.enum(['vscode', 'cursor', 'windsurf']),
  localOnly: z.boolean(),
  cloudApproved: z.boolean(),
  cloudApprovedUrl: baseUrlSchema.optional(),
  rules: ruleSchema.optional(),
  checkers: z.array(checkerSchema).refine((items) => new Set(items.map(({ id }) => id)).size === items.length,
    'Checker IDs must be unique').default([]),
});
const patchSchema = settingsSchema.partial().extend({
  checkers: settingsSchema.shape.checkers.unwrap().optional(),
  approveCheckers: z.array(z.string()).optional(),
});
type Settings = Omit<z.infer<typeof settingsSchema>, 'rules'> & { rules: Record<RuleId, boolean> };

const defaults: Settings = {
  baseUrl: 'https://api.openai.com/v1', fastModel: 'gpt-4o', deepModel: 'o3-mini',
  ideProtocol: 'vscode', localOnly: false, cloudApproved: false, rules: defaultRules, checkers: [],
};

export { isLoopbackUrl };

export class SettingsStore {
  private readonly file: string;
  private settings: Settings;

  constructor({ settingsFile, baseDir = userDataRoot() }: { settingsFile?: string; baseDir?: string } = {}) {
    this.file = settingsFile ?? path.join(baseDir, 'settings.json');
    let json: string | undefined;
    try {
      json = readFileSync(this.file, 'utf8');
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
    try {
      const stored = json === undefined ? defaults : settingsSchema.parse(JSON.parse(json));
      this.settings = { ...stored, rules: { ...defaultRules, ...stored.rules } };
      if (stored.localOnly || stored.cloudApprovedUrl !== stored.baseUrl) this.settings.cloudApproved = false;
    } catch {
      throw new Error('Invalid CodeScope settings file');
    }
  }

  private getApiKey() {
    return this.settings.apiKey || (process.env.CODESCOPE_API_KEY ?? process.env.OPENAI_API_KEY)?.trim() || undefined;
  }

  resolveRuntimeProvider(tier: 'fast' | 'deep' = 'fast') {
    const { baseUrl, fastModel, deepModel, proxyUrl, localOnly, cloudApproved, cloudApprovedUrl } = this.settings;
    return { baseUrl, proxyUrl, model: tier === 'deep' ? deepModel : fastModel, apiKey: this.getApiKey(),
      isLoopback: isLoopbackUrl(baseUrl), localOnly, cloudApproved: cloudApproved && cloudApprovedUrl === baseUrl };
  }

  resolveTestProvider({ baseUrl, model, apiKey, localOnly, proxyUrl, tier }: z.infer<typeof settingsTestSchema>) {
    baseUrl = normalizeBaseUrl(baseUrl);
    return { baseUrl, model, localOnly, tier, proxyUrl: proxyUrl ?? this.settings.proxyUrl,
      apiKey: apiKey ?? (baseUrl === this.settings.baseUrl ? this.getApiKey() : undefined) };
  }

  getView(): SettingsView {
    const { baseUrl, proxyUrl, fastModel, deepModel, apiKey, ideProtocol, localOnly, cloudApproved, cloudApprovedUrl, rules, checkers } = this.settings;
    const hasApiKey = this.getApiKey() !== undefined;
    return {
      provider: { baseUrl, proxyUrl, fastModel, deepModel, hasApiKey, keySource: apiKey ? 'stored' : hasApiKey ? 'env' : 'none' },
      ideProtocol, localOnly, cloudApproved: cloudApproved && cloudApprovedUrl === baseUrl, rules: { ...rules }, checkers: structuredClone(checkers),
    };
  }

  update(patch: unknown): SettingsView {
    const { checkers, approveCheckers, cloudApprovedUrl, ...updates } = patchSchema.parse(patch);
    const previous = new Map(this.settings.checkers.map((checker) => [checker.id, checker]));
    const next = { ...this.settings, ...updates, rules: { ...this.settings.rules, ...updates.rules },
      checkers: checkers?.map((checker) => {
        const saved = previous.get(checker.id);
        const unchanged = saved?.command === checker.command && JSON.stringify(saved.args) === JSON.stringify(checker.args);
        return { ...checker, allowed: checker.allowed && (!!approveCheckers?.includes(checker.id) || (unchanged && saved.allowed)) };
      }) ?? this.settings.checkers,
    };
    if (next.baseUrl !== this.settings.baseUrl) {
      if (updates.apiKey === undefined) delete next.apiKey;
      if (updates.cloudApproved !== true) next.cloudApproved = false;
    }
    if (updates.cloudApproved === true) {
      const approvedUrl = cloudApprovedUrl ?? updates.baseUrl;
      if (approvedUrl !== next.baseUrl) throw new RepoPathError('Cloud approval endpoint has changed', 409);
      next.cloudApprovedUrl = approvedUrl;
    }
    if (next.localOnly) next.cloudApproved = false;
    if (!next.cloudApproved) delete next.cloudApprovedUrl;
    if (next.apiKey === '') delete next.apiKey;
    writeAtomic(this.file, JSON.stringify(next, null, 2) + '\n');
    this.settings = next;
    return this.getView();
  }
}
