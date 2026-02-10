import { ProxyAgent, type Dispatcher } from "undici";

const agentCache = new Map<string, ProxyAgent>();

function pickProxyUrl(url: URL): string | undefined {
  const protocol = url.protocol;
  const env = process.env;
  if (protocol === "https:") {
    return (
      env.HTTPS_PROXY ??
      env.https_proxy ??
      env.ALL_PROXY ??
      env.all_proxy
    );
  }
  if (protocol === "http:") {
    return (
      env.HTTP_PROXY ??
      env.http_proxy ??
      env.ALL_PROXY ??
      env.all_proxy
    );
  }
  return env.ALL_PROXY ?? env.all_proxy;
}

function parseNoProxy(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function stripPort(host: string): string {
  const idx = host.indexOf(":");
  return idx === -1 ? host : host.slice(0, idx);
}

function matchesNoProxy(hostname: string, entry: string): boolean {
  const host = stripPort(hostname).toLowerCase();
  const rule = stripPort(entry).toLowerCase();
  if (!rule) return false;
  if (rule === "*") return true;
  if (rule.startsWith(".")) {
    return host.endsWith(rule);
  }
  return host === rule || host.endsWith(`.${rule}`);
}

function isNoProxy(hostname: string): boolean {
  const entries = parseNoProxy(process.env.NO_PROXY ?? process.env.no_proxy);
  if (entries.length === 0) return false;
  return entries.some((entry) => matchesNoProxy(hostname, entry));
}

export function getProxyDispatcher(url: URL): Dispatcher | undefined {
  const proxyUrl = pickProxyUrl(url);
  if (!proxyUrl) return undefined;
  if (isNoProxy(url.hostname)) return undefined;

  const cached = agentCache.get(proxyUrl);
  if (cached) return cached;

  const agent = new ProxyAgent(proxyUrl);
  agentCache.set(proxyUrl, agent);
  return agent;
}

export function applyProxyDispatcher(init: RequestInit, url: URL): RequestInit {
  const dispatcher = getProxyDispatcher(url);
  if (!dispatcher) return init;
  return { ...init, dispatcher } as RequestInit;
}
