import { useEffect, useRef, useState } from 'react';
import type { CodeToken, HighlightChunk, HighlightJob } from './code-model';

let worker: Worker | undefined;
let sequence = 0;

export function useHighlight(lines: string[], language: HighlightJob['language'], theme: HighlightJob['theme'], initialLine: number) {
  const startingLine = useRef(initialLine);
  startingLine.current = initialLine;
  const [result, setResult] = useState<{ source: string[]; theme: HighlightJob['theme']; tokens: CodeToken[][] }>();

  useEffect(() => {
    if (language === 'plain' || !lines.length) return;
    const instance = worker ??= new Worker(new URL('./workers/shiki.worker.ts', import.meta.url), { type: 'module' });
    const id = ++sequence;
    const tokens: CodeToken[][] = [];
    let frame = 0;
    const receive = ({ data }: MessageEvent<HighlightChunk>) => {
      if (data.id !== id) return;
      data.lines.forEach((line, offset) => { tokens[data.start + offset] = line; });
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setResult({ source: lines, theme, tokens });
      });
    };
    instance.addEventListener('message', receive);
    const palette = getComputedStyle(document.documentElement);
    instance.postMessage({
      id, lines, language, theme, background: palette.getPropertyValue('--workspace').trim(),
      foreground: palette.getPropertyValue('--text').trim(),
      firstLine: Math.max(0, Math.min(lines.length - 1, startingLine.current - 1)),
    } satisfies HighlightJob);
    return () => {
      instance.removeEventListener('message', receive);
      instance.postMessage({ cancel: id });
      cancelAnimationFrame(frame);
    };
  }, [lines, language, theme]);

  return result?.source === lines && result.theme === theme ? result.tokens : undefined;
}
