import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { RepoConventions } from '@codescope/shared';
import { isMissingPath, RepoPathError, resolveSafeRepoPath } from './security.js';

const conventionPaths = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md'];
const excerptLimit = 3_000;

export function readRepoConventions(repoRootReal: string): RepoConventions {
  const files = conventionPaths.flatMap((path) => {
    try {
      const file = resolveSafeRepoPath(repoRootReal, path);
      if (!statSync(file).isFile()) return [];
      const fd = openSync(file, 'r');
      try {
        const buffer = Buffer.alloc(excerptLimit * 4);
        const length = readSync(fd, buffer);
        const text = new TextDecoder().decode(buffer.subarray(0, length), { stream: length === buffer.length })
          .replace(/\r\n?/g, '\n').trim();
        return text ? [{ path, text }] : [];
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error instanceof RepoPathError || isMissingPath(error)) return [];
      throw error;
    }
  });
  let remaining = excerptLimit - files.reduce((total, { path }) => total + path.length + 5, 0);
  const sources = files.map(({ path, text }, index) => {
    const limit = Math.floor(remaining / (files.length - index));
    let excerpt = text;
    if (text.length > limit) {
      const lastLine = text.lastIndexOf('\n', limit - 2);
      const cut = lastLine >= limit / 2 ? lastLine : limit - 2;
      excerpt = text.slice(0, cut).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '\n…';
    }
    remaining -= excerpt.length;
    return { path, excerpt };
  });
  return { sources, combinedExcerpt: sources.map(({ path, excerpt }) => `## ${path}\n${excerpt}`).join('\n\n') };
}
