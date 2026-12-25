import { execFile } from 'node:child_process';
import path from 'node:path';
import type { Diagnostic, ExternalCheckerConfig } from '@codescope/shared';
import { z } from 'zod';
import { normalizeRepoPath, RepoPathError, resolveSafeRepoPath } from './security.js';

const timeout = 30_000;
const command = z.string().trim().min(1).refine((value) => !/[|&;<>()`$%!^"'*?\r\n\0]/.test(value),
  'Expected an executable path without shell metacharacters');
export const checkerSchema = z.strictObject({
  id: z.string().trim().min(1), name: z.string().trim().min(1), command,
  args: z.array(z.string().refine((arg) => !arg.includes('\0'), 'Argument contains a null byte')),
  enabled: z.boolean(), allowed: z.boolean(),
});

const colonDiagnostic = /^(.+?):(\d+)(?::(\d+))?:\s*(.+)$/;
const tscDiagnostic = /^(.+?)\((\d+)(?:,\s*(\d+))?\):\s*(.+)$/;

export function parseCheckerOutput(repoRootReal: string, checkerId: string, output: string): Diagnostic[] {
  return [...new Set(output.split(/\r?\n/))].flatMap((row, index) => {
    const match = row.trim().match(colonDiagnostic) ?? row.trim().match(tscDiagnostic);
    if (!match) return [];
    const [, reportedPath, lineText, , detail] = match;
    const line = Number(lineText);
    if (!Number.isSafeInteger(line) || line < 1) return [];
    try {
      const filename = reportedPath!.replaceAll('\\', '/');
      const filePath = normalizeRepoPath(path.isAbsolute(filename) ? path.relative(repoRootReal, filename) : filename);
      resolveSafeRepoPath(repoRootReal, filePath, true);
      const severity = detail!.match(/^(error|warning|info)(?:\s+\w+)?\s*:\s*/i);
      const message = detail!.slice(severity?.[0].length ?? 0).trim();
      return message ? [{
        id: `external:${checkerId}:${index}`, source: 'external', ruleId: checkerId, filePath, line,
        severity: severity?.[1]?.toLowerCase() === 'info' || /\[Info(?:\/[^\]]+)?\]$/i.test(message) ? 'info' : 'warning',
        message,
      }] : [];
    } catch (error) {
      if (error instanceof RepoPathError) return [];
      throw error;
    }
  });
}

function runChecker(repoRootReal: string, checker: ExternalCheckerConfig) {
  const { id, name, args } = checker;
  const failed = (error: string) => ({ diagnostics: [], result: { id, name, exitCode: -1, count: 0, error } });
  const parsed = checkerSchema.safeParse(checker);
  if (!parsed.success) return Promise.resolve(failed('Invalid checker configuration'));
  const { command } = parsed.data;
  const executable = path.win32.basename(command).toLowerCase();
  if (/^(?:cmd|powershell|pwsh|sh|bash|dash|zsh|fish|ksh|csh|tcsh)(?:\.exe)?$/.test(executable) ||
      (process.platform === 'win32' && /\.(?:cmd|bat|ps1)$/.test(executable))) {
    return Promise.resolve(failed('Use an executable or node with a script path'));
  }
  const file = /^node(?:\.exe)?$/i.test(command) ? process.execPath : command;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(CODESCOPE_API_KEY|OPENAI_API_KEY|NODE_OPTIONS)$/i.test(key)));
  return new Promise<{ diagnostics: Diagnostic[]; result: {
    id: string; name: string; exitCode: number; count: number; error?: string;
  } }>((resolve, reject) => {
    execFile(file, args, {
      cwd: repoRootReal, env, shell: false, windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      try {
        const diagnostics = parseCheckerOutput(repoRootReal, id, `${stdout}\n${stderr}`);
        const failure = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Output limit exceeded'
          : error?.killed ? 'Timed out after 30s'
            : error && typeof error.code !== 'number' ? `Execution failed (${error.code ?? error.signal ?? 'unknown'})`
              : undefined;
        resolve({ diagnostics, result: {
          id, name, exitCode: typeof error?.code === 'number' ? error.code : error ? -1 : 0,
          count: diagnostics.length, ...(failure && { error: failure }),
        } });
      } catch (failure) {
        reject(failure);
      }
    });
  });
}

export async function runExternalCheckers(repoRootReal: string, checkers: readonly ExternalCheckerConfig[]) {
  const results = await Promise.all(checkers.filter(({ enabled, allowed }) => enabled && allowed)
    .map((checker) => runChecker(repoRootReal, checker)));
  return { diagnostics: results.flatMap(({ diagnostics }) => diagnostics), ran: results.map(({ result }) => result) };
}
