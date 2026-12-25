import { parentPort } from 'node:worker_threads';
import { Language, Parser } from 'web-tree-sitter';
import { z } from 'zod';
import { ruleIds, sourceLines } from '@codescope/shared';
import { extractCommentLines, extractDiagnostics, extractFileAst, extractIndexFacts, extractSelectionSlice } from './extract.js';
import { grammarFiles } from './grammars.js';
import type { GrammarLanguage } from './grammars.js';

const source = z.strictObject({
  id: z.int().positive(),
  path: z.string().min(1),
  language: z.enum(['cpp', 'glsl', 'typescript', 'tsx', 'javascript', 'python']),
  content: z.string(),
  contentHash: z.string(),
});
const requestSchema = z.discriminatedUnion('op', [
  source.extend({ op: z.literal('parseFile') }),
  source.extend({ op: z.literal('indexFile') }),
  source.extend({ op: z.literal('diagnostics'), rules: z.record(z.enum(ruleIds), z.boolean()) }),
  source.extend({ op: z.literal('sliceSelection'), startLine: z.int().positive(), endLine: z.int().positive() }),
]);

const port = parentPort;
if (!port) throw new Error('AST worker requires a parent port');
await Parser.init();
const parser = new Parser();
const languages = new Map<GrammarLanguage, Language>();

port.on('message', async (message: unknown) => {
  const request = requestSchema.safeParse(message);
  if (!request.success) {
    port.postMessage({ id: source.shape.id.safeParse((message as { id?: unknown } | null)?.id).data, error: 'Invalid AST request' });
    return;
  }
  const { id, path, language, content, contentHash } = request.data;
  try {
    const lines = request.data.op === 'indexFile' ? [] : sourceLines(content);
    if (request.data.op === 'sliceSelection' &&
        (request.data.startLine > request.data.endLine || request.data.endLine > lines.length)) {
      throw new Error('Selection is outside the source');
    }
    let grammar = languages.get(language);
    if (!grammar) {
      grammar = await Language.load(grammarFiles[language]);
      languages.set(language, grammar);
    }
    parser.setLanguage(grammar);
    const tree = parser.parse(content);
    if (!tree) throw new Error('Tree-sitter did not return a tree');
    try {
      const result = request.data.op === 'parseFile'
        ? { ast: extractFileAst(path, language, tree, contentHash), commentLines: extractCommentLines(tree, lines) }
        : request.data.op === 'indexFile' ? extractIndexFacts(language, tree)
        : request.data.op === 'diagnostics' ? extractDiagnostics(path, language, tree, lines, request.data.rules)
        : extractSelectionSlice(path, language, tree, lines, request.data.startLine, request.data.endLine);
      port.postMessage({ id, result });
    } finally {
      tree.delete();
    }
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
