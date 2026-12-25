import { createRequire } from 'node:module';
import type { Language } from '@codescope/shared';

const resolve = createRequire(import.meta.url).resolve;
export type GrammarLanguage = Exclude<Language, 'plain'>;

export const grammarFiles: Readonly<Record<GrammarLanguage, string>> = {
  cpp: resolve('tree-sitter-wasm/cpp/tree-sitter-cpp.wasm'),
  glsl: resolve('tree-sitter-wasm/glsl/tree-sitter-glsl.wasm'),
  typescript: resolve('tree-sitter-wasm/typescript/tree-sitter-typescript.wasm'),
  tsx: resolve('tree-sitter-wasm/tsx/tree-sitter-tsx.wasm'),
  javascript: resolve('tree-sitter-wasm/javascript/tree-sitter-javascript.wasm'),
  python: resolve('tree-sitter-wasm/python/tree-sitter-python.wasm'),
};
