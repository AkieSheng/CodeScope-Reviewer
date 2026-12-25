#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer, createSessionToken, defaultPort, loopbackHost } from '@codescope/server';

function openBrowser(url: string) {
  const [command, args] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/c', 'start "" "' + url + '"']] as const
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]] as const;
  const browser = spawn(command, args, {
    detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: process.platform === 'win32',
  });
  browser.on('error', (error) => console.error(`Could not open browser: ${error.message}`));
  browser.unref();
}

async function main() {
  const count = process.env.CODESCOPE_VBS_ARG_COUNT;
  const { values, positionals } = parseArgs({
    args: count === undefined ? undefined
      : Array.from({ length: Number(count) }, (_, index) => process.env[`CODESCOPE_VBS_ARG_${index}`] ?? ''),
    allowPositionals: true,
    options: {
      port: { type: 'string' }, 'no-open': { type: 'boolean' }, sidecar: { type: 'string' }, cwd: { type: 'boolean' },
    },
  });
  const [repoPath] = positionals;
  if (positionals.length > 1 || values.cwd && repoPath !== undefined || values.sidecar === '') {
    throw new Error('Usage: codescope [repoPath | --cwd] [--port <n>] [--no-open] [--sidecar <filePath>]');
  }
  const port = values.port === undefined ? defaultPort : Number(values.port);
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || port > 65535)) {
    throw new Error('--port must be between 0 and 65535');
  }
  const index = fileURLToPath(import.meta.resolve('@codescope/web/dist/index.html'));
  if (!existsSync(index)) throw new Error('Web UI is missing. Run pnpm build first.');
  const token = createSessionToken();
  const app = createServer({
    repoRoot: values.cwd ? process.cwd() : repoPath === undefined ? undefined : resolve(repoPath),
    port, token, staticDir: dirname(index), sidecarFile: values.sidecar,
  });
  const address = await app.listen({ host: loopbackHost, port }).catch((error: NodeJS.ErrnoException) => {
    if (values.port !== undefined || error.code !== 'EADDRINUSE') throw error;
    return app.listen({ host: loopbackHost, port: 0 });
  });
  const url = `${address}/#token=${token}`;
  console.log(`CodeScope listening at ${url}`);
  if (!values['no-open']) openBrowser(url);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
