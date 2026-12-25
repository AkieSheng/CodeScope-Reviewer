export * from './languages.js';
export * from './types.js';

export function normalizeBaseUrl(rawUrl: string): string {
  const value = rawUrl.trim();
  return (URL.parse(value)?.href ?? value).replace(/\/+$/, '');
}

export function sourceLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  const url = URL.parse(rawUrl);
  return !!url && ['http:', 'https:'].includes(url.protocol) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}
