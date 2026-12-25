import type { AstSymbol, FileAst, FileDiff } from '@codescope/shared';

export interface ParsedFile {
  ast: FileAst;
  commentLines: number[];
}

interface DiffSource extends ParsedFile {
  lines: string[];
}

const structKinds = new Set<AstSymbol['kind']>(['class', 'struct', 'enum', 'interface', 'uniform', 'buffer']);

export function computeDiffRiskTags(
  diff: FileDiff, ast: FileAst | undefined, lines: string[], commentLines: number[] = [], before?: DiffSource,
): string[] {
  const removed = new Set<number>();
  const added = new Set<number>();
  const oldComments = new Set(before?.commentLines);
  const newComments = new Set(commentLines);
  let onlyWhitespace = true;
  let changed = false;
  for (const { rows } of diff.hunks) {
    for (const row of rows) {
      if (row.kind === 'context') continue;
      changed = true;
      if (!row.text.trim()) continue;
      const isAdd = row.kind === 'add';
      const line = (isAdd ? row.newLine : row.oldLine)!;
      const source = isAdd ? lines : before?.lines;
      const comments = isAdd ? newComments : oldComments;
      const text = line === 1 ? row.text.replace(/^\uFEFF/, '') : row.text;
      if (source?.[line - 1] === text) {
        if (comments.has(line)) continue;
        (isAdd ? added : removed).add(line);
      }
      onlyWhitespace = false;
    }
  }
  if (changed && onlyWhitespace) return ['Whitespace'];

  const tags = new Set<string>();
  for (const [file, changedLines] of [[ast, added], [before?.ast, removed]] as const) {
    if (!file || !changedLines.size) continue;
    const sorted = [...changedLines].sort((a, b) => a - b);
    function overlaps(start: number, end: number) {
      let left = 0;
      let right = sorted.length;
      while (left < right) {
        const mid = (left + right) >>> 1;
        if (sorted[mid]! < start) left = mid + 1;
        else right = mid;
      }
      return (sorted[left] ?? Infinity) <= end;
    }
    const stack = [...file.symbols];
    while (stack.length) {
      const symbol = stack.pop()!;
      if (!overlaps(symbol.startLine, symbol.endLine)) continue;
      if (symbol.children) stack.push(...symbol.children);
      if (structKinds.has(symbol.kind)) tags.add('Struct');
      if (symbol.kind === 'function' || symbol.kind === 'method') {
        const headerEnd = symbol.bodyStartLine === undefined ? symbol.endLine : Math.min(symbol.bodyStartLine,
          symbol.startLine + symbol.signature.split('\n').length - 1);
        if (overlaps(symbol.startLine, headerEnd)) tags.add('API');
        if (symbol.bodyStartLine !== undefined && overlaps(symbol.bodyStartLine, symbol.bodyEndLine!)) tags.add('Logic');
      }
    }
  }
  return ['API', 'Struct', 'Logic'].filter((tag) => tags.has(tag));
}
