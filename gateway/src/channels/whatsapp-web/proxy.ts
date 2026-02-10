import { HttpsProxyAgent } from "https-proxy-agent";
import type { Agent } from "https";

function pickProxyUrl(): string | undefined {
  const env = process.env;
  const custom = env.WHATSAPP_PROXY_URL?.trim();
  if (custom) return custom;

  return (
    env.HTTPS_PROXY ??
    env.https_proxy ??
    env.HTTP_PROXY ??
    env.http_proxy ??
    env.ALL_PROXY ??
    env.all_proxy
  );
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

export function getWhatsAppProxyAgent(): Agent | undefined {
  if (resolveBool(process.env.WHATSAPP_DISABLE_PROXY)) return undefined;

  const proxyUrl = pickProxyUrl();
  if (!proxyUrl) return undefined;

  const hosts = ["web.whatsapp.com", "whatsapp.com", "whatsapp.net"];
  if (hosts.some((host) => isNoProxy(host))) return undefined;

  return new HttpsProxyAgent(proxyUrl);
}

function resolveBool(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}
