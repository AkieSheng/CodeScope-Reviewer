import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isLoopbackUrl } from '@codescope/shared';
import { Agent, fetch, Pool, ProxyAgent } from 'undici';
import type { Dispatcher, RequestInit } from 'undici';

const execFileAsync = promisify(execFile);
const dispatchers = new Map<string, Dispatcher>();
let windowsProxy: { expires: number; settings: Promise<Record<string, string>> } | undefined;

function bypassesProxy(url: URL, rules: string, windows = false) {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return rules.toLowerCase().split(/[;,\s]+/).some((rule) => {
    if (!rule) return false;
    if (rule === '*' || (windows && rule === '<local>' && !/[.:]/.test(host))) return true;
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(rule);
    const hostPort = bracket ?? /^([^:]+):(\d+)$/.exec(rule);
    if (hostPort?.[2] && hostPort[2] !== port) return false;
    const pattern = hostPort?.[1] ?? rule;
    if (windows && pattern.includes('*')) {
      const escaped = pattern.split('*').map((part) => part.replace(/[.+?^$(){}|[\]\\]/g, '\\$&'));
      return new RegExp('^' + escaped.join('.*') + '$').test(host);
    }
    if (pattern.startsWith('.') || pattern.startsWith('*.')) {
      return host.endsWith(pattern.replace(/^\*/, ''));
    }
    return host === pattern;
  });
}

function internetSettings() {
  if (!windowsProxy || Date.now() >= windowsProxy.expires) {
    const settings = execFileAsync('reg.exe', ['query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true, timeout: 2_000 })
      .then(({ stdout }) => Object.fromEntries([...stdout.matchAll(/^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_\w+\s+([^\r\n]+)/gm)]
        .map(([, key, value]) => [key, value!.trim()])))
      .catch(() => ({}));
    windowsProxy = { expires: Date.now() + 10_000, settings };
  }
  return windowsProxy.settings;
}

async function resolveProxy(url: URL, explicit?: string) {
  if (isLoopbackUrl(url.href)) return;
  if (explicit) return explicit;
  const env = process.env;
  if (bypassesProxy(url, env.no_proxy || env.NO_PROXY || '')) return;
  const configured = (url.protocol === 'https:' && (env.https_proxy || env.HTTPS_PROXY)) || env.http_proxy || env.HTTP_PROXY;
  if (configured) return configured;
  if (process.platform !== 'win32') return;
  const { ProxyEnable, ProxyServer, ProxyOverride } = await internetSettings();
  if (Number(ProxyEnable) !== 1 || !ProxyServer || bypassesProxy(url, ProxyOverride ?? '', true)) return;
  if (!ProxyServer.includes('=')) return ProxyServer;
  const protocols = new Map(ProxyServer.split(';').map((entry) => entry.trim().split('=', 2) as [string, string]));
  return protocols.get(url.protocol.slice(0, -1)) ?? protocols.get('http');
}

export async function fetchUpstream(rawUrl: string, init: RequestInit, {
  proxyUrl, connectTimeoutMs = 30_000, headersTimeoutMs = 120_000, bodyTimeoutMs = 120_000,
}: { proxyUrl?: string; connectTimeoutMs?: number; headersTimeoutMs?: number; bodyTimeoutMs?: number } = {}) {
  const url = new URL(rawUrl);
  const proxy = await resolveProxy(url, proxyUrl);
  init.signal?.throwIfAborted();
  const uri = proxy && (/^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
  const key = JSON.stringify([uri, connectTimeoutMs, headersTimeoutMs, bodyTimeoutMs]);
  let dispatcher = dispatchers.get(key);
  if (!dispatcher) {
    const timeouts = { connectTimeout: connectTimeoutMs, headersTimeout: headersTimeoutMs, bodyTimeout: bodyTimeoutMs };
    dispatcher = uri ? new ProxyAgent({ uri, ...timeouts, proxyTls: { timeout: connectTimeoutMs },
      requestTls: { timeout: connectTimeoutMs }, clientFactory: (origin, options) => new Pool(origin, { ...options, ...timeouts }),
    }) : new Agent(timeouts);
    if (dispatchers.size >= 8) {
      const oldest = dispatchers.keys().next().value!;
      void dispatchers.get(oldest)!.close().catch(() => {});
      dispatchers.delete(oldest);
    }
    dispatchers.set(key, dispatcher);
  }
  return fetch(url, { ...init, dispatcher, redirect: 'error' });
}
