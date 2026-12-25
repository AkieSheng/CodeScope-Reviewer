import type { Language } from './languages.js';

export interface NormalizedDocument {
  path: string;
  language: Language;
  content: string;
  lineCount: number;
  contentHash: string;
  tooLarge: boolean;
  truncated: boolean;
  isBinary: boolean;
}

export type GitStatus = 'M' | 'A' | 'D' | 'R' | 'U';

export interface GitOverview {
  isGitRepo: boolean;
  branch: string | null;
  branches: string[];
  defaultBaseBranch: string | null;
  headHash: string | null;
  headSubject: string | null;
  workingStatusMap: Record<string, GitStatus>;
  stagedStatusMap: Record<string, GitStatus>;
}

export interface RepoFileEntry {
  relPath: string;
  language: Language;
  gitStatus?: GitStatus;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  date: string;
  refs: string[];
  subject: string;
}

export interface RepoInfo {
  name: string;
  root: string;
  git: GitOverview;
  files: RepoFileEntry[];
}

export interface WorkspaceSummary {
  root: string;
  name: string;
  lastOpenedAt: string;
}

export interface WorkspacesView {
  active: WorkspaceSummary | null;
  recent: WorkspaceSummary[];
}

export type DiffMode = 'working' | 'staged' | 'head' | 'branch' | 'commit';
export type LodMode = 'skeleton' | 'diff' | 'full';
export type ThemeId = 'system' | 'github-dark-default' | 'dark-plus' | 'one-dark-pro' | 'catppuccin-mocha' |
  'github-light-default' | 'light-plus' | 'one-light' | 'catppuccin-latte';

export interface DiffRow {
  id: string;
  kind: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  rows: DiffRow[];
}

export interface FileDiff {
  path: string;
  mode: DiffMode;
  isUntracked: boolean;
  hunks: DiffHunk[];
  semanticRiskTags: string[];
}

export interface FoldRange {
  startLine: number;
  endLine: number;
  label: string;
  paramCount?: number;
  kind: 'function' | 'type' | 'block';
}

export type SymbolKind = 'namespace' | 'class' | 'struct' | 'enum' | 'interface' | 'function' | 'method' |
  'uniform' | 'buffer' | 'field' | 'alias';

export interface SymbolParam {
  name: string;
  type?: string;
}

export interface AstSymbol {
  name: string;
  kind: SymbolKind;
  signature: string;
  signatureHash: string;
  bodyHash: string;
  startLine: number;
  endLine: number;
  bodyStartLine?: number;
  bodyEndLine?: number;
  params?: SymbolParam[];
  valueType?: string;
  children?: AstSymbol[];
}

export interface SyntacticOccurrence {
  line: number;
  startCol: number;
  endCol: number;
  role: 'decl' | 'write' | 'read';
}

export interface FileAst {
  path: string;
  contentHash: string;
  language: Language;
  symbols: AstSymbol[];
  folds: FoldRange[];
  includes: string[];
  identifiers: Record<string, SyntacticOccurrence[]>;
  brackets?: Record<number, Array<[column: number, level: number]>>;
}

export interface SymbolMatch {
  filePath: string;
  name: string;
  kind: SymbolKind;
  signature: string;
  startLine: number;
  endLine: number;
  snippet: string;
  confidence: 'exact' | 'candidate';
}

export interface SymbolRelation {
  name: string;
  kind: SymbolKind;
  filePath: string;
  line: number;
  signature: string;
}

export interface SymbolRelations {
  target: string;
  kind?: SymbolKind | 'parameter';
  declaredType?: string;
  typeMatches: SymbolMatch[];
  usedBy: SymbolRelation[];
  uses: SymbolRelation[];
}

export type EgoGraphKind = 'calls' | 'types' | 'files';

export interface EgoGraphNode {
  id: string;
  label: string;
  kind: string;
  filePath: string;
  line: number;
  role: 'focus' | 'upstream' | 'downstream';
  changed?: boolean;
  impacted?: boolean;
  moreUp?: number;
  moreDown?: number;
}

export interface EgoGraphEdge { id: string; source: string; target: string }

export interface EgoGraph {
  kind: EgoGraphKind;
  focusId: string;
  nodes: EgoGraphNode[];
  edges: EgoGraphEdge[];
  nextSkipUp?: number;
  nextSkipDown?: number;
  truncated?: boolean;
}

export const ruleIds = [
  'long-function', 'many-params', 'deep-nesting', 'bool-flag-param', 'cpp-style', 'glsl-duplicate-binding',
] as const;
export type RuleId = typeof ruleIds[number];

export interface Diagnostic {
  id: string;
  source: 'builtin' | 'external';
  ruleId: string;
  filePath: string;
  line: number;
  endLine?: number;
  severity: 'info' | 'warning';
  message: string;
  messageZh?: string;
}

export interface SelectionStatement {
  startLine: number;
  endLine: number;
  kind: string;
}

export interface SelectionSkeleton {
  path: string;
  startLine: number;
  endLine: number;
  enclosingSignature?: string;
  lineCount: number;
  calls: string[];
  assignments: string[];
  statements: SelectionStatement[];
  diffStats?: { added: number; deleted: number; context: number };
}

export interface SlicedContext {
  path: string;
  language: Language;
  startLine: number;
  endLine: number;
  expandedStartLine: number;
  expandedEndLine: number;
  headers: string[];
  enclosingContext?: string;
  typeDefinitions: string[];
  callees: Array<{ name: string; code: string }>;
  selectionWithLines: string;
  formattedText: string;
}

export interface SliceResponse {
  skeleton: SelectionSkeleton;
  context: SlicedContext;
}

export interface SidecarGroupItem {
  file: string;
  symbol?: string;
  startLine?: number;
  endLine?: number;
  note?: string;
}

export interface SidecarGroup {
  id: string;
  title: string;
  rationale?: string;
  items: SidecarGroupItem[];
}

export interface SidecarSymbolNote {
  intent: string;
  tradeoffs?: string;
  risks?: string[];
}

export interface SidecarPackage {
  version: string;
  title: string;
  summary?: string;
  groups: SidecarGroup[];
  symbols: Record<string, SidecarSymbolNote>;
  ranges?: Array<{ file: string; startLine: number; endLine: number; intent: string; risks?: string[] }>;
}

export interface RepoConventions {
  sources: Array<{ path: string; excerpt: string }>;
  combinedExcerpt: string;
}

export interface ExternalCheckerConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  allowed: boolean;
}

export interface ExplainConventionNote {
  kind: 'convention' | 'risk';
  text: string;
  lines?: [number, number];
}

export interface ExplainSummary {
  purpose: string;
  inputs: string[];
  effects: string[];
  externals: string[];
  findings?: ExplainConventionNote[];
}

export interface ExplainStep {
  lines: [number, number];
  label: string;
  logic: string;
  diffRowIds?: string[];
}

export interface ExplainRequest {
  approvedBaseUrl?: string;
  locale?: 'zh' | 'en';
  mode: 'code' | 'diff';
  path: string;
  startLine?: number;
  endLine?: number;
  diffRows?: DiffRow[];
  granularity?: 'block' | 'line';
  tier?: 'fast' | 'deep';
  includeConventions?: boolean;
  bypassCache?: boolean;
}

export type ExplainStreamEvent =
  | { type: 'skeleton'; skeleton: SelectionSkeleton; context: SlicedContext; cached?: boolean }
  | { type: 'summary'; summary: ExplainSummary }
  | { type: 'step'; step: ExplainStep }
  | { type: 'finding'; finding: ExplainConventionNote }
  | { type: 'raw'; text: string }
  | { type: 'done'; cached: boolean; model?: string }
  | {
    type: 'error';
    code?: 'CLOUD_APPROVAL_REQUIRED' | 'LOCAL_ONLY_BLOCKED' | 'API_KEY_MISSING' | 'UPSTREAM_ERROR' | 'TIMEOUT';
    message: string;
    detail?: string;
    baseUrl?: string;
    preview?: string;
  };

export interface OptionalTag {
  targetType: 'commit' | 'file' | 'symbol';
  targetKey: string;
  label: string;
  contentHash: string;
  updatedAt: string;
  stale?: boolean;
}

export interface ExportSnapshot {
  createdAt: string;
  files: Record<string, string>;
}

export interface ReviewNote {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName?: string;
  tag: string;
  comment: string;
  snippet: string;
  contextHash: string;
  status: 'open' | 'verify' | 'resolved';
  createdAt: string;
  updatedAt: string;
}

export interface SettingsView {
  provider: {
    baseUrl: string;
    proxyUrl?: string;
    fastModel: string;
    deepModel: string;
    hasApiKey: boolean;
    keySource: 'env' | 'stored' | 'none';
  };
  ideProtocol: 'vscode' | 'cursor' | 'windsurf';
  localOnly: boolean;
  cloudApproved: boolean;
  rules: Record<RuleId, boolean>;
  checkers: ExternalCheckerConfig[];
}

export type SettingsTestResult = { ok: true; latencyMs: number; model: string } |
  { ok: false; status?: number; error: string; detail?: string; code?: 'LOCAL_ONLY_BLOCKED' | 'UPSTREAM_ERROR' | 'TIMEOUT' };
