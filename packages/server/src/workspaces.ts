import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceSummary } from '@codescope/shared';
import { z } from 'zod';
import { isMissingPath, RepoPathError } from './security.js';
import { userDataRoot, writeAtomic } from './storage.js';

const windows = process.platform === 'win32';
const recentLimit = 15;
const registrySchema = z.object({ recent: z.array(z.object({
  root: z.string(), name: z.string(), lastOpenedAt: z.iso.datetime(),
})) });
const execFileAsync = promisify(execFile);

export function sameWorkspace(left: string, right: string) {
  return path.relative(left, right) === '';
}

export class WorkspaceRegistry {
  constructor(private readonly file = path.join(userDataRoot(), 'workspaces.json')) {}

  list(): WorkspaceSummary[] {
    try {
      return registrySchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8'))).data?.recent.slice(0, recentLimit) ?? [];
    } catch (error) {
      if (isMissingPath(error) || error instanceof SyntaxError) return [];
      throw error;
    }
  }

  record(root: string): WorkspaceSummary {
    const entry = { root, name: path.basename(root) || root, lastOpenedAt: new Date().toISOString() };
    this.write([entry, ...this.list().filter((item) => !sameWorkspace(item.root, root))].slice(0, recentLimit));
    return entry;
  }

  remove(root: string): void {
    const recent = this.list();
    const remaining = recent.filter((item) => !sameWorkspace(item.root, root));
    if (remaining.length !== recent.length) this.write(remaining);
  }

  private write(recent: WorkspaceSummary[]) {
    writeAtomic(this.file, JSON.stringify({ recent }, null, 2) + '\n');
  }
}

export function resolveWorkspace(target: string): string {
  if (!target.trim() || target.includes('\0')) throw new RepoPathError('Invalid workspace path', 400);
  try {
    const root = realpathSync.native(path.resolve(target));
    if (!statSync(root).isDirectory()) throw new RepoPathError('Workspace path must be a directory', 400);
    return root;
  } catch (error) {
    if (isMissingPath(error)) throw new RepoPathError('Workspace folder not found', 404);
    if (error instanceof Error && 'code' in error) throw new RepoPathError('Cannot access workspace folder', 400);
    throw error;
  }
}

export async function listWorkspaceDirectories(target?: string) {
  if (!target && windows) {
    const roots = await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async (letter) => {
      const root = `${letter}:\\`;
      return (await stat(root).catch(() => undefined))?.isDirectory() ? { name: root, path: root } : null;
    }));
    return { path: null, parent: null, directories: roots.filter((root) => root !== null) };
  }
  const root = resolveWorkspace(target || path.parse(process.cwd()).root);
  const parent = path.dirname(root);
  const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissingPath(error)) throw new RepoPathError('Workspace folder not found', 404);
    throw new RepoPathError('Cannot access workspace folder', 400);
  });
  const directories = (await Promise.all(entries.map(async (entry) => {
    const target = path.join(root, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink() && (await stat(target).catch(() => undefined))?.isDirectory()) {
      return { name: entry.name, path: target };
    }
  }))).filter((entry) => entry !== undefined).sort((left, right) => left.name.localeCompare(right.name));
  return { path: root, parent: parent === root ? null : parent, directories };
}

export async function pickFolderNative(signal?: AbortSignal): Promise<string | null> {
  if (!windows) return null;
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    Add-Type -AssemblyName System.Windows.Forms
    $owner = New-Object System.Windows.Forms.Form
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    try {
      $owner.TopMost = $true
      $owner.ShowInTaskbar = $false
      if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::WriteLine($dialog.SelectedPath)
      }
    } finally {
      $dialog.Dispose()
      $owner.Dispose()
    }
  `;
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
    windowsHide: true, timeout: 300_000, signal,
  });
  return stdout.replace(/\r?\n$/, '') || null;
}
