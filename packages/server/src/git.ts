import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { languageForPath, sourceLines } from '@codescope/shared';
import ignore from 'ignore';
import type { DiffHunk, DiffMode, FileDiff, GitCommitEntry, GitOverview, GitStatus, RepoFileEntry } from '@codescope/shared';
import { maxDocumentSize, normalizeDocument, readNormalizedDocument } from './document.js';
import { RepoPathError, isMissingPath, normalizeRepoPath, resolveSafeRepoPath } from './security.js';

const execFileAsync = promisify(execFile);
const skippedDirectories = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'target']);
const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color'];
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

async function gitBytes(repoRootReal: string, args: string[]): Promise<Buffer> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'diff.suppressBlankEmpty=false',
      '--no-optional-locks', '--literal-pathspecs', ...args,
    ], { cwd: repoRootReal, encoding: 'buffer', timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' } });
    return stdout;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new RepoPathError('Diff output too large', 400);
    }
    throw error;
  }
}

async function git(repoRootReal: string, args: string[]): Promise<string> {
  return (await gitBytes(repoRootReal, args)).toString('utf8');
}

export async function readDiffRevision(repoRootReal: string, filePath: string, revisions: string[]) {
  for (const revision of revisions) {
    let oid: string;
    try {
      oid = (await git(repoRootReal, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}:./${filePath}`])).trim();
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 1) continue;
      throw error;
    }
    const type = (await git(repoRootReal, ['cat-file', '-t', oid])).trim();
    if (type === 'blob' && Number(await git(repoRootReal, ['cat-file', '-s', oid])) <= maxDocumentSize) {
      return normalizeDocument(filePath, await gitBytes(repoRootReal, ['cat-file', 'blob', oid]));
    }
    return undefined;
  }
}

async function gitPrefix(repoRootReal: string): Promise<string | null> {
  try {
    const output = await git(repoRootReal, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
    if (output.startsWith('false\n')) return null;
    if (!output.startsWith('true\n') || !output.endsWith('\n')) throw new Error('Invalid Git worktree response');
    return output.slice(5, -1);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    if (error instanceof Error && 'code' in error && error.code === 128 &&
        'stderr' in error && String(error.stderr).includes('not a git repository')) {
      return null;
    }
    throw error;
  }
}

function nulFields(output: string): string[] {
  if (!output) return [];
  if (!output.endsWith('\0')) throw new Error('Unterminated Git output');
  return output.slice(0, -1).split('\0');
}

async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(prefix: string, parents: Array<{ prefix: string; patterns: ReturnType<typeof ignore> }>) {
    const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
    const matchers = entries.some((entry) => entry.name === '.gitignore' && entry.isFile())
      ? [...parents, { prefix, patterns: ignore().add(await readFile(path.join(root, prefix, '.gitignore'), 'utf8')) }]
      : parents;
    for (const entry of entries) {
      const relPath = prefix + entry.name;
      const directory = entry.isDirectory();
      let ignored = false;
      for (const matcher of matchers) {
        const match = matcher.patterns.test(relPath.slice(matcher.prefix.length) + (directory ? '/' : ''));
        if (match.ignored || match.unignored) ignored = match.ignored;
      }
      if (ignored) continue;
      if (directory && !skippedDirectories.has(entry.name.toLowerCase())) {
        await visit(`${relPath}/`, matchers);
      } else if (entry.isFile() && entry.name !== '.git') {
        files.push(relPath);
      }
    }
  }
  await visit('', []);
  return files;
}

export async function listRepoFiles(repoRootReal: string, isGitRepo?: boolean): Promise<RepoFileEntry[]> {
  const useGit = isGitRepo ?? await gitPrefix(repoRootReal) !== null;
  const paths = useGit
    ? nulFields(await git(repoRootReal, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']))
    : await walkFiles(repoRootReal);
  return [...new Set(paths)].sort().map((relPath) => ({ relPath, language: languageForPath(relPath) }));
}

function gitStatus(code: string): GitStatus | undefined {
  switch (code) {
    case ' ': return undefined;
    case 'T': return 'M';
    case 'C': return 'A';
    case 'M': case 'A': case 'D': case 'R': case 'U': return code;
    default: throw new Error('Invalid Git status code');
  }
}

export async function getGitOverview(repoRootReal: string): Promise<GitOverview> {
  const prefix = await gitPrefix(repoRootReal);
  const working = new Map<string, GitStatus>();
  const staged = new Map<string, GitStatus>();
  let branch: string | null = null;
  let branches: string[] = [];
  let headHash: string | null = null;
  let headSubject: string | null = null;

  if (prefix !== null) {
    const [status, refs] = await Promise.all([
      git(repoRootReal, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--', '.']),
      git(repoRootReal, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    ]);
    branches = refs.split('\n').filter(Boolean);
    const [header, ...entries] = nulFields(status);
    if (!header?.startsWith('## ')) throw new Error('Missing Git branch header');
    const branchStatus = header.slice(3);
    const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(branchStatus);
    branch = unborn ? unborn[1]! : branchStatus.split('...')[0] ?? null;
    if (branch === 'HEAD (no branch)') branch = null;

    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (entry.length < 4 || entry[2] !== ' ') throw new Error('Invalid Git status entry');
      const xy = entry.slice(0, 2);
      const name = entry.slice(3);
      if (/[RC]/.test(xy) && !entries[++index]) throw new Error('Missing Git rename source');
      if (!name.startsWith(prefix)) continue;
      const relPath = name.slice(prefix.length);
      if (xy === '??') {
        working.set(relPath, 'U');
      } else if (conflicts.has(xy)) {
        working.set(relPath, 'U');
        staged.set(relPath, 'U');
      } else {
        const indexStatus = gitStatus(xy[0]!);
        const worktreeStatus = gitStatus(xy[1]!);
        if (indexStatus) staged.set(relPath, indexStatus);
        if (worktreeStatus) working.set(relPath, worktreeStatus);
      }
    }

    if (!unborn) {
      const output = await git(repoRootReal, ['log', '-1', '--no-notes', '--no-show-signature', '--format=%H%x00%s', 'HEAD', '--']);
      const separator = output.indexOf('\0');
      const hash = output.slice(0, separator);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash) || !output.endsWith('\n')) {
        throw new Error('Invalid Git HEAD response');
      }
      headHash = hash;
      headSubject = output.slice(separator + 1, -1);
    }
  }

  return {
    isGitRepo: prefix !== null, branch, branches, headHash, headSubject,
    defaultBaseBranch: ['main', 'master'].find((name) => name !== branch && branches.includes(name)) ?? null,
    workingStatusMap: Object.fromEntries(working), stagedStatusMap: Object.fromEntries(staged),
  };
}

function parseHunks(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const lines = patch.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.startsWith('@@')) continue;
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!header) throw new Error('Invalid Git diff hunk header');

    const oldStart = Number(header[1]);
    const oldCount = Number(header[2] ?? 1);
    const newStart = Number(header[3]);
    const newCount = Number(header[4] ?? 1);
    if (![oldStart, oldCount, newStart, newCount, oldStart + oldCount, newStart + newCount].every(Number.isSafeInteger) ||
        (oldCount > 0 && oldStart === 0) || (newCount > 0 && newStart === 0)) {
      throw new Error('Invalid Git diff line range');
    }

    const hunk: DiffHunk = { oldStart, oldCount, newStart, newCount, rows: [] };
    let oldLine = oldStart;
    let newLine = newStart;
    while (oldLine < oldStart + oldCount || newLine < newStart + newCount) {
      const row = lines[++index];
      if (row?.startsWith('\\ ')) continue;
      const marker = row?.[0];
      if (!row || (marker !== ' ' && marker !== '+' && marker !== '-')) {
        throw new Error('Invalid Git diff row');
      }
      hunk.rows.push({
        id: `h${hunks.length}-r${hunk.rows.length}`,
        kind: marker === '+' ? 'add' : marker === '-' ? 'del' : 'context',
        oldLine: marker === '+' ? null : oldLine++,
        newLine: marker === '-' ? null : newLine++,
        text: row.slice(1).replace(/\r$/, ''),
      });
    }
    if (oldLine !== oldStart + oldCount || newLine !== newStart + newCount) throw new Error('Invalid Git diff hunk length');
    hunks.push(hunk);
  }
  return hunks;
}

async function resolveCommit(repo: string, ref: string): Promise<string | undefined> {
  try {
    return (await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).trim();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return;
    throw error;
  }
}

export async function getGitLog(repoRootReal: string, limit = 50): Promise<GitCommitEntry[]> {
  if (await gitPrefix(repoRootReal) === null) return [];
  const head = await resolveCommit(repoRootReal, 'HEAD');
  if (!head) return [];
  const output = await git(repoRootReal, ['log', '-n', String(limit), '--topo-order', '--decorate=short',
    '--no-notes', '--no-show-signature', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x00', head, '--']);
  return nulFields(output.replace(/\n$/, '')).map((record) => {
    const [hash, shortHash, parents, author, date, refs, ...subject] = record.replace(/^\n/, '').split('\x1f');
    return { hash: hash!, shortHash: shortHash!, parents: parents!.split(' ').filter(Boolean), author: author!, date: date!,
      refs: refs!.split(', ').filter(Boolean), subject: subject.join('\x1f') };
  });
}

type DiffRevisions = [before: string, after: string];

async function diffRevisions(repo: string, mode: DiffMode, ref?: string): Promise<DiffRevisions | undefined> {
  let baseCommit: string | undefined;
  const base = mode === 'branch' ? ref : undefined;
  if (mode === 'branch') {
    if (!base || base.startsWith('-') || /[\s\p{Cc}]/u.test(base)) throw new RepoPathError('Invalid base ref', 400);
    try {
      await git(repo, ['check-ref-format', '--allow-onelevel', base]);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 1) throw new RepoPathError('Invalid base ref', 400);
      throw error;
    }
    baseCommit = await resolveCommit(repo, base);
    if (!baseCommit) throw new RepoPathError('Unknown base ref', 400);
  }
  if (mode === 'commit' && (!ref || ref.startsWith('-') || /[\s\p{Cc}]/u.test(ref))) {
    throw new RepoPathError('Invalid commit ref', 400);
  }
  const head = await resolveCommit(repo, mode === 'commit' ? ref! : 'HEAD');
  if (mode === 'commit' && !head) throw new RepoPathError('Unknown commit ref', 400);
  if (!head) return;
  if (!baseCommit) {
    const parent = await resolveCommit(repo, `${head}~1`);
    return [parent ?? (head.length === 40 ? emptyTree : createHash('sha256').update('tree 0\0').digest('hex')), head];
  }
  try {
    const ancestor = (await git(repo, ['merge-base', baseCommit, head])).trim();
    return [ancestor, head];
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) throw new RepoPathError('Base and HEAD have no common ancestor', 400);
    throw error;
  }
}

export async function getDiffFiles(repo: string, mode: DiffMode, ref?: string): Promise<Record<string, GitStatus>> {
  if (mode === 'working' || mode === 'staged') {
    const overview = await getGitOverview(repo);
    return mode === 'working' ? overview.workingStatusMap : overview.stagedStatusMap;
  }
  if (await gitPrefix(repo) === null) return {};
  const revisions = await diffRevisions(repo, mode, ref);
  if (!revisions) return {};
  const fields = nulFields(await git(repo, ['diff', ...diffOptions, '--relative', '--no-renames', '--name-status', '-z', ...revisions, '--']));
  const files = new Map<string, GitStatus>();
  for (let i = 0; i < fields.length; i += 2) {
    const status = gitStatus(fields[i]!);
    if (status) files.set(fields[i + 1]!, status);
  }
  return Object.fromEntries(files);
}

export async function getFileDiff(
  repo: string, filePath: string, mode: DiffMode, ignoreWhitespace: boolean, ref?: string,
): Promise<FileDiff> {
  return (await getFileDiffDetails(repo, filePath, mode, ignoreWhitespace, ref)).diff;
}

export async function getFileDiffDetails(
  repoRootReal: string, relPath: string, mode: DiffMode, ignoreWhitespace: boolean, ref?: string,
): Promise<{ diff: FileDiff; revisions?: DiffRevisions }> {
  const filePath = normalizeRepoPath(relPath);
  resolveSafeRepoPath(repoRootReal, filePath, true);
  const entry = lstatSync(path.join(repoRootReal, filePath), { throwIfNoEntry: false });
  if (entry?.isDirectory()) throw new RepoPathError('Expected a repository file path', 400);
  const diff: FileDiff = { path: filePath, mode, isUntracked: false, hunks: [], semanticRiskTags: [] };
  if (await gitPrefix(repoRootReal) === null) return { diff };
  const historical = mode !== 'working' && mode !== 'staged';
  const revisions = historical ? await diffRevisions(repoRootReal, mode, ref) : undefined;
  if (historical && !revisions) return { diff };

  if (mode === 'working') {
    const untracked = nulFields(await git(repoRootReal, ['ls-files', '--others', '--exclude-standard', '-z', '--', filePath]));
    if (untracked.includes(filePath)) {
      diff.isUntracked = true;
      const document = readNormalizedDocument(repoRootReal, filePath);
      const lines = sourceLines(document.content);
      if (lines.length > 0) {
        diff.hunks.push({
          oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length,
          rows: lines.map((text, index) => ({ id: `h0-r${index}`, kind: 'add', oldLine: null, newLine: index + 1, text })),
        });
      }
      return { diff };
    }
  }

  // Use the index's ours stage for a two-sided working diff of an unresolved file.
  const options = ['diff', ...diffOptions, '--relative',
    ...(revisions ? ['--no-renames', ...revisions] : [mode === 'staged' ? '--cached' : '--ours'])];
  const patch = await git(repoRootReal, [...options, ...(ignoreWhitespace ? ['-w'] : []), '-U3', '--', filePath]);
  diff.hunks = parseHunks(patch);
  return { diff, revisions };
}

export async function getDiskStatus(repoRootReal: string): Promise<{
  headHash: string | null; changedCount: number; fingerprint: string;
}> {
  const { isGitRepo, headHash, workingStatusMap, stagedStatusMap } = await getGitOverview(repoRootReal);
  const stagedPaths = Object.keys(stagedStatusMap);
  const changed = new Set([...Object.keys(workingStatusMap), ...stagedPaths]);
  const paths = (isGitRepo ? [...changed] : await walkFiles(repoRootReal)).sort();
  const staged = stagedPaths.length
    ? await git(repoRootReal, ['diff', '--cached', ...diffOptions, '--raw', '--no-abbrev', '-z', '--', '.'])
    : '';
  const hash = createHash('sha256').update(JSON.stringify([headHash, staged]));

  for (const file of paths) {
    let stamp: string | null = null;
    try {
      const resolved = resolveSafeRepoPath(repoRootReal, file);
      const stat = statSync(resolved, { bigint: true });
      stamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if (!(error instanceof RepoPathError) && !isMissingPath(error)) throw error;
    }
    hash.update(JSON.stringify([file, workingStatusMap[file], stagedStatusMap[file], stamp]));
  }
  return { headHash, changedCount: changed.size, fingerprint: hash.digest('hex') };
}
