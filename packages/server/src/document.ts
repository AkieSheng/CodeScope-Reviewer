import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { languageForPath, sourceLines } from '@codescope/shared';
import type { NormalizedDocument } from '@codescope/shared';
import { RepoPathError, normalizeRepoPath, resolveSafeRepoPath } from './security.js';

export const maxDocumentSize = 2 * 1024 * 1024;
const binarySampleSize = 8 * 1024;

function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function emptyDocument(relPath: string): NormalizedDocument {
  return {
    path: normalizeRepoPath(relPath),
    language: languageForPath(relPath),
    content: '',
    lineCount: 0,
    contentHash: hashContent(''),
    tooLarge: false,
    truncated: false,
    isBinary: false,
  };
}

export function normalizeDocument(relPath: string, bytes: Buffer): NormalizedDocument {
  const document = emptyDocument(relPath);
  if (bytes.length > maxDocumentSize) return { ...document, tooLarge: true, truncated: true };
  if (bytes.subarray(0, binarySampleSize).includes(0)) return { ...document, isBinary: true };
  const content = bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return { ...document, content, lineCount: sourceLines(content).length, contentHash: hashContent(content) };
}

export function readNormalizedDocument(repoRootReal: string, relPath: string): NormalizedDocument {
  const filePath = resolveSafeRepoPath(repoRootReal, relPath);
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new RepoPathError('Expected a regular file', 400);
  const tooLarge = () => ({ ...emptyDocument(relPath), tooLarge: true, truncated: true });
  if (stat.size > maxDocumentSize) return tooLarge();

  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size > maxDocumentSize) return tooLarge();
    let buffer = Buffer.allocUnsafe(size + 1);
    let length = 0;
    while (true) {
      const bytesRead = readSync(fd, buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > maxDocumentSize) return tooLarge();
      if (length === buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(buffer.length * 2, maxDocumentSize + 1));
        buffer.copy(grown);
        buffer = grown;
      }
    }
    return normalizeDocument(relPath, buffer.subarray(0, length));
  } finally {
    closeSync(fd);
  }
}
