import type { ExplainRequest, ExplainStreamEvent } from '@codescope/shared';
import { translate } from './i18n';
import type { Locale } from './i18n';

const tokenKey = 'codescope.session';
const hash = new URLSearchParams(location.hash.slice(1));
let token = '';
let workspaceHeader: string | undefined;

export function setRequestWorkspace(root: string | undefined) {
  workspaceHeader = root === undefined ? undefined : encodeURIComponent(root);
}
if (hash.has('token')) {
  token = hash.get('token') ?? '';
  history.replaceState(history.state, '', location.pathname + location.search);
}
try {
  if (hash.has('token')) sessionStorage.setItem(tokenKey, token);
  else token = sessionStorage.getItem(tokenKey) ?? '';
} catch {
  // The launch token remains usable in memory when storage is disabled.
}

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function requestErrorText(error: unknown, locale: Locale) {
  const t = translate(locale);
  if (!(error instanceof RequestError)) return t('requestFailed');
  switch (error.message) {
    case 'No workspace selected': return t('noWorkspace');
    case 'Workspace has changed': return t('workspaceChanged');
    case 'Invalid workspace path': return t('invalidWorkspacePath');
    case 'Workspace path must be a directory': return t('workspaceNotDirectory');
    case 'Workspace folder not found': return t('workspaceNotFound');
    case 'Cannot access workspace folder': return t('workspaceAccessDenied');
    case 'Workspace contains CodeScope data storage': return t('workspaceStorageOverlap');
    case 'Could not open the native folder picker': return t('nativePickerFailed');
    case 'A folder picker is already open': return t('nativePickerBusy');
    case 'Cloud approval endpoint has changed': return t('providerEndpointChanged');
    case 'Diff output too large': return t('diffTooLarge');
    case 'File not found': return t('fileNotFound');
    case 'Tag not found': return t('tagNotFound');
    case 'Note not found': return t('noteNotFound');
    case 'Explanation stream unavailable': return t('streamUnavailable');
  }
  if (error.status === 401) return t('unauthorized');
  if (error.status === 403) return t('forbidden');
  if (locale === 'en') return error.message;
  if (error.status === 404) return t('notFound');
  if (error.status === 400) return error.message === 'HTTP 400' ? t('invalidRequest') : `${t('invalidRequest')} · ${error.message}`;
  return `${t('requestFailed')} (HTTP ${error.status})`;
}

type Options = Omit<RequestInit, 'body'> & { body?: unknown };

async function request(path: string, { body, headers, ...options }: Options = {}) {
  const response = await fetch(`/api/${path}`, {
    ...options,
    redirect: 'error',
    headers: {
      ...headers,
      Authorization: `Bearer ${token}`,
      ...(workspaceHeader !== undefined && { 'X-CodeScope-Workspace': workspaceHeader }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new RequestError(data?.error ?? `HTTP ${response.status}`, response.status);
  }
  return response;
}

export async function api<T>(path: string, options?: Options): Promise<T> {
  const response = await request(path, options);
  return response.status === 204 ? undefined as T : response.json();
}

export function fileQuery(path: string) {
  return new URLSearchParams({ path }).toString();
}

export async function streamExplain(input: ExplainRequest, controller: AbortController, onEvent: (event: ExplainStreamEvent) => void) {
  const response = await request('explain/selection', {
    method: 'POST', body: input, signal: controller.signal, headers: { Accept: 'text/event-stream' },
  });
  if (!response.body) throw new RequestError('Explanation stream unavailable', response.status);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  function consume(frame: string) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart()).join('\n');
    if (data) onEvent(JSON.parse(data) as ExplainStreamEvent);
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const frames = (pending + value).split(/\r?\n\r?\n/);
      pending = frames.pop() ?? '';
      frames.forEach(consume);
    }
    consume(pending);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
