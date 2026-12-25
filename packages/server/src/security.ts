import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';

export class RepoPathError extends Error {
  constructor(message: string, readonly statusCode: 400 | 403 | 404 | 409) {
    super(message);
  }
}

export function createSessionToken(): string {
  return randomBytes(32).toString('hex');
}

export function addApiGuard(app: FastifyInstance, port: number, token: string): void {
  const expected = Buffer.from(`Bearer ${token}`);

  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route === '/api/health' || (!route?.startsWith('/api/') && !request.url.startsWith('/api/'))) return;

    const address = app.server.address();
    const apiPort = address && typeof address === 'object' ? address.port : port;
    const host = request.headers.host;
    if ((request.raw.headersDistinct?.host?.length ?? 1) !== 1 ||
        (host !== `127.0.0.1:${apiPort}` && host !== `localhost:${apiPort}`)) {
      return reply.code(403).send({ error: 'Host is not allowed' });
    }

    const auth = Buffer.from(request.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return reply.code(401).send({ error: 'Invalid session token' });
    }
  });
}

export function normalizeRepoPath(relPath: string): string {
  const windows = process.platform === 'win32';
  const parts = relPath.split(/[/\\]/);
  if (!relPath || relPath.includes('\0') || path.win32.isAbsolute(relPath) ||
      /^[a-z]:/i.test(relPath) || parts.some((part) => (windows ? part.trimEnd() : part) === '..') ||
      (windows && relPath.includes(':'))) {
    throw new RepoPathError('Expected a relative path inside the repository', 400);
  }

  const segments = windows ? parts : relPath.split('/');
  const normalized = segments.filter((part) => part && part !== '.').join('/');
  if (!normalized) throw new RepoPathError('Expected a repository file path', 400);
  return normalized;
}

export function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export function resolveDataPath(file: string): string {
  const absolute = path.resolve(file);
  try { return realpathSync.native(absolute); }
  catch (error) {
    const parent = path.dirname(absolute);
    if (!isMissingPath(error) || parent === absolute) throw error;
    return path.join(resolveDataPath(parent), path.basename(absolute));
  }
}

export function resolveSafeRepoPath(repoRootReal: string, relPath: string, allowMissing = false): string {
  let candidate = path.join(repoRootReal, normalizeRepoPath(relPath));
  const missingParts: string[] = [];

  while (true) {
    let real: string;
    try {
      real = realpathSync.native(candidate);
    } catch (error) {
      if (!isMissingPath(error)) throw error;
      if (!allowMissing || candidate === repoRootReal) throw new RepoPathError('File not found', 404);
      try {
        if (lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new RepoPathError('Cannot resolve repository symlink', 403);
        }
      } catch (statError) {
        if (!isMissingPath(statError)) throw statError;
      }
      missingParts.unshift(path.basename(candidate));
      candidate = path.dirname(candidate);
      continue;
    }

    // On Windows path.relative compares paths case-insensitively.
    const relative = path.relative(repoRootReal, real);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new RepoPathError('Path resolves outside the repository', 403);
    }
    return path.join(real, ...missingParts);
  }
}
