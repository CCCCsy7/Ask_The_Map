import { Type } from "@sinclair/typebox";

import type { McpTool } from "./types";
import { applyProxyDispatcher } from "./http-proxy";

type MapboxToolOptions = {
  accessToken?: string;
  baseUrl?: string;
};

function resolveBaseUrl(baseUrl: string | undefined, defaultBaseUrl: string): string {
  const raw = (baseUrl ?? defaultBaseUrl).trim();
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function assertConfigured(accessToken: string | undefined): string {
  if (!accessToken) {
    throw new Error("Mapbox is not configured. Set MAPBOX_ACCESS_TOKEN.");
  }
  return accessToken;
}

async function fetchJson(url: URL, signal: AbortSignal | undefined): Promise<unknown> {
  const res = await fetch(url, applyProxyDispatcher({ signal }, url));
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    throw new Error(`Mapbox API returned invalid JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    throw new Error(`Mapbox API error (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return json;
}

export function createMapboxMcpTools(options: MapboxToolOptions): McpTool[] {
  const baseUrl = resolveBaseUrl(options.baseUrl, "https://api.mapbox.com");

  const isochroneParams = Type.Object({
    center: Type.Object({
      lat: Type.Number({ description: "Latitude" }),
      lng: Type.Number({ description: "Longitude" }),
    }),
    profile: Type.Optional(
      Type.Union([Type.Literal("driving"), Type.Literal("walking"), Type.Literal("cycling")], {
        description: "Travel profile. Default driving.",
      }),
    ),
    contoursMinutes: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: 120 }), {
        description: "Contour minutes array. Default [15].",
        minItems: 1,
        maxItems: 4,
      }),
    ),
    polygons: Type.Optional(Type.Boolean({ description: "Return polygons. Default true." })),
    denoise: Type.Optional(
      Type.Number({
        description: "Denoise factor (0-1). Optional.",
        minimum: 0,
        maximum: 1,
      }),
    ),
    generalize: Type.Optional(
      Type.Integer({
        description: "Geometry simplification in meters. Default 200.",
        minimum: 0,
        maximum: 5000,
      }),
    ),
    includeGeojson: Type.Optional(
      Type.Boolean({
        description: "Include full GeoJSON response (can be large). Default false.",
      }),
    ),
  });

  const isochroneTool: McpTool<typeof isochroneParams> = {
    name: "mapbox_isochrone",
    description: "Generate isochrone polygons (travel time contours) via Mapbox Isochrone API.",
    parameters: isochroneParams,
    execute: async (params, signal) => {
      const accessToken = assertConfigured(options.accessToken);

      const profile = params.profile ?? "driving";
      const minutes = (params.contoursMinutes ?? [15]).slice(0, 4);
      const polygons = params.polygons ?? true;
      const generalize = params.generalize ?? 200;

      const lon = params.center.lng;
      const lat = params.center.lat;

      const path = `isochrone/v1/mapbox/${encodeURIComponent(profile)}/${encodeURIComponent(
        `${lon},${lat}`,
      )}`;
      const url = new URL(path, baseUrl);
      url.searchParams.set("access_token", accessToken);
      url.searchParams.set("contours_minutes", minutes.join(","));
      url.searchParams.set("polygons", polygons ? "true" : "false");
      if (typeof params.denoise === "number") url.searchParams.set("denoise", String(params.denoise));
      if (typeof generalize === "number") url.searchParams.set("generalize", String(generalize));

      const json = (await fetchJson(url, signal)) as {
        type?: unknown;
        features?: unknown;
        bbox?: unknown;
      };

      const featureCount = Array.isArray(json.features) ? json.features.length : 0;
      const bbox = Array.isArray(json.bbox) ? json.bbox : undefined;

      return {
        profile,
        center: params.center,
        contoursMinutes: minutes,
        polygons,
        generalize,
        bbox,
        featureCount,
        geojson: params.includeGeojson ? json : undefined,
      };
    },
  };

  return [isochroneTool];
}
