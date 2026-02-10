import "dotenv/config";

export type Env = {
  port: number;
  logLevel: string;
  whatsappAuthDir: string;
  inboundDebounceMs: number;
  geminiApiUrl?: string;
  geminiModel: string;
  googleMapsApiKey?: string;
  googleMapsApiUrl?: string;
  googleRoutesApiUrl?: string;
  mapboxAccessToken?: string;
  mapboxApiUrl?: string;
};

function readRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

export function loadEnv(): Env {
  // Pi expects GEMINI_API_KEY for provider "google". Keep compatibility with older naming.
  if (!process.env.GEMINI_API_KEY && process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    process.env.GEMINI_API_KEY = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  }
  // Compatibility: some environments use GOOGLE_API_KEY / GOOGLE_API_URL for Gemini proxy setups.
  if (!process.env.GEMINI_API_KEY && process.env.GOOGLE_API_KEY) {
    process.env.GEMINI_API_KEY = process.env.GOOGLE_API_KEY;
  }

  if (!process.env.GEMINI_API_URL && process.env.GOOGLE_GENERATIVE_AI_API_URL) {
    process.env.GEMINI_API_URL = process.env.GOOGLE_GENERATIVE_AI_API_URL;
  }
  if (!process.env.GEMINI_API_URL && process.env.GOOGLE_API_URL) {
    process.env.GEMINI_API_URL = process.env.GOOGLE_API_URL;
  }

  if (!process.env.GEMINI_MODEL && process.env.GOOGLE_MODEL) {
    process.env.GEMINI_MODEL = process.env.GOOGLE_MODEL;
  }

  if (!process.env.MAPBOX_ACCESS_TOKEN && process.env.MAPBOX_TOKEN) {
    process.env.MAPBOX_ACCESS_TOKEN = process.env.MAPBOX_TOKEN;
  }

  readRequiredEnv("GEMINI_API_KEY");

  const portRaw = process.env.PORT ?? "3001";
  const port = Number(portRaw);
  if (!Number.isFinite(port) || port <= 0) {
    throw new Error(`Invalid PORT: ${portRaw}`);
  }

  return {
    port,
    logLevel: process.env.LOG_LEVEL ?? "info",
    whatsappAuthDir: process.env.WHATSAPP_AUTH_DIR ?? ".data/whatsapp-auth",
    inboundDebounceMs: resolveNonNegativeMs(process.env.INBOUND_DEBOUNCE_MS) ?? 0,
    geminiApiUrl: resolveOptionalUrl("GEMINI_API_URL", process.env.GEMINI_API_URL),
    geminiModel: resolveOptionalNonEmpty(process.env.GEMINI_MODEL) ?? "gemini-2.5-flash",
    googleMapsApiKey: resolveOptionalNonEmpty(process.env.GOOGLE_MAPS_API_KEY),
    googleMapsApiUrl: resolveOptionalUrl("GOOGLE_MAPS_API_URL", process.env.GOOGLE_MAPS_API_URL),
    googleRoutesApiUrl: resolveOptionalUrl(
      "GOOGLE_ROUTES_API_URL",
      process.env.GOOGLE_ROUTES_API_URL,
    ),
    mapboxAccessToken: resolveOptionalNonEmpty(process.env.MAPBOX_ACCESS_TOKEN),
    mapboxApiUrl: resolveOptionalUrl("MAPBOX_API_URL", process.env.MAPBOX_API_URL),
  };
}

function resolveNonNegativeMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.trunc(n));
}

function resolveOptionalNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  if (!v) return undefined;
  return v;
}

function resolveOptionalUrl(name: string, value: unknown): string | undefined {
  const v = resolveOptionalNonEmpty(value);
  if (!v) return undefined;
  try {
    // Validate format early; keep original string for downstream libraries.
    // eslint-disable-next-line no-new
    new URL(v);
    return v;
  } catch {
    throw new Error(`Invalid URL for ${name}: ${v}`);
  }
}
