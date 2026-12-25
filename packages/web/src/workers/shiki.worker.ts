import { createHighlighterCore } from 'shiki/core';
import type { GrammarState } from 'shiki/core';
import { createOnigurumaEngine } from 'shiki/engine/oniguruma';
import wasm from 'shiki/wasm';
import type { HighlightJob, HighlightChunk } from '../code-model';
import { tokenContrast } from '../token-contrast';

const highlighter = createHighlighterCore({
  engine: createOnigurumaEngine(wasm),
  langs: [
    import('shiki/langs/cpp.mjs'), import('shiki/langs/glsl.mjs'), import('shiki/langs/typescript.mjs'),
    import('shiki/langs/tsx.mjs'), import('shiki/langs/javascript.mjs'), import('shiki/langs/python.mjs'),
  ],
  themes: [],
});
const themes = {
  'github-dark-default': () => import('shiki/themes/github-dark-default.mjs'),
  'dark-plus': () => import('shiki/themes/dark-plus.mjs'),
  'one-dark-pro': () => import('shiki/themes/one-dark-pro.mjs'),
  'catppuccin-mocha': () => import('shiki/themes/catppuccin-mocha.mjs'),
  'github-light-default': () => import('shiki/themes/github-light-default.mjs'),
  'light-plus': () => import('shiki/themes/light-plus.mjs'),
  'one-light': () => import('shiki/themes/one-light.mjs'),
  'catppuccin-latte': () => import('shiki/themes/catppuccin-latte.mjs'),
} satisfies Record<HighlightJob['theme'], () => Promise<unknown>>;
void highlighter.catch(() => {});
let latest = 0;

self.onmessage = async ({ data }: MessageEvent<HighlightJob | { cancel: number }>) => {
  if ('cancel' in data) {
    if (latest === data.cancel) latest = 0;
    return;
  }
  const { id, lines, language, theme, firstLine, background, foreground } = data;
  latest = id;
  if (language === 'plain') return;
  try {
    const shiki = await highlighter;
    if (!shiki.getLoadedThemes().includes(theme)) await shiki.loadTheme(themes[theme]());
    if (latest !== id) return;
    const readable = tokenContrast(background, foreground);
    let grammarState: GrammarState | undefined;
    const chunkSize = 96;
    function emit(start: number, count: number, state?: GrammarState) {
      const tokens = shiki.codeToTokensBase(lines.slice(start, start + count).join('\n'), {
        lang: language, theme, grammarState: state,
      });
      const chunk: HighlightChunk = {
        id, start, lines: tokens.map((line) => line.map(({ content, color, fontStyle }) =>
          ({ content, color: color && readable(color), fontStyle }))),
      };
      self.postMessage(chunk);
      return shiki.getLastGrammarState(tokens);
    }
    if (firstLine >= chunkSize) emit(firstLine, chunkSize);
    for (let start = 0; start < lines.length && latest === id; start += chunkSize) {
      grammarState = emit(start, chunkSize, grammarState);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch {
    // Raw source remains available if highlighting fails.
  }
};
