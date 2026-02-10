import { Type } from "@sinclair/typebox";

import type { McpTool } from "./types";
import { applyProxyDispatcher } from "./http-proxy";

type GoogleMapsToolOptions = {
  apiKey?: string;
  baseUrl?: string;
  routesBaseUrl?: string;
};

type LatLng = { lat: number; lng: number };

function resolveBaseUrl(baseUrl: string | undefined, defaultBaseUrl: string): string {
  const raw = (baseUrl ?? defaultBaseUrl).trim();
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function assertConfigured(apiKey: string | undefined): string {
  if (!apiKey) {
    throw new Error("Google Maps is not configured. Set GOOGLE_MAPS_API_KEY.");
  }
  return apiKey;
}

async function fetchJson(url: URL, signal: AbortSignal | undefined): Promise<unknown> {
  const res = await fetch(url, applyProxyDispatcher({ signal }, url));
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    throw new Error(`Google Maps API returned invalid JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const msg = (json as { error_message?: unknown })?.error_message;
    throw new Error(
      `Google Maps API error (HTTP ${res.status}): ${typeof msg === "string" ? msg : text.slice(0, 300)}`,
    );
  }
  return json;
}

function pickLatLng(value: unknown): LatLng | undefined {
  const lat = (value as { lat?: unknown })?.lat;
  const lng = (value as { lng?: unknown })?.lng;
  if (typeof lat !== "number" || typeof lng !== "number") return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { lat, lng };
}

function pickRoutesLatLng(value: unknown): LatLng | undefined {
  const latLng = (value as { latLng?: { latitude?: unknown; longitude?: unknown } })?.latLng;
  const lat = latLng?.latitude ?? (value as { latitude?: unknown }).latitude;
  const lng = latLng?.longitude ?? (value as { longitude?: unknown }).longitude;
  if (typeof lat !== "number" || typeof lng !== "number") return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { lat, lng };
}

function parseLatLngString(value: string): LatLng | undefined {
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return undefined;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  return { lat, lng };
}

function buildRoutesWaypoint(value: string) {
  const parsed = parseLatLngString(value);
  if (parsed) {
    return {
      location: {
        latLng: {
          latitude: parsed.lat,
          longitude: parsed.lng,
        },
      },
    };
  }
  return { address: value };
}

function parseDurationSeconds(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^(\d+)(?:\.(\d+))?s$/);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds : undefined;
}

function formatDistance(meters: number | undefined): string | undefined {
  if (typeof meters !== "number" || !Number.isFinite(meters)) return undefined;
  if (meters >= 1000) {
    return `${(meters / 1000).toFixed(1)} km`;
  }
  return `${Math.round(meters)} m`;
}

function formatDuration(seconds: number | undefined): string | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hours} h ${rem} min` : `${hours} h`;
}

export function createGoogleMapsMcpTools(options: GoogleMapsToolOptions): McpTool[] {
  const baseUrl = resolveBaseUrl(options.baseUrl, "https://maps.googleapis.com/maps/api");
  const routesBaseUrl = resolveBaseUrl(options.routesBaseUrl, "https://routes.googleapis.com");

  const geocodeParams = Type.Object({
    address: Type.String({ description: "Address/place name to geocode." }),
    language: Type.Optional(Type.String({ description: "Language code (e.g. zh-CN). Optional." })),
    region: Type.Optional(Type.String({ description: "Region code (e.g. cn, us). Optional." })),
    maxResults: Type.Optional(
      Type.Integer({ description: "Max results to return (1-10). Default 3.", minimum: 1, maximum: 10 }),
    ),
  });

  const geocodeTool: McpTool<typeof geocodeParams> = {
    name: "google_maps_geocode",
    description: "Geocode an address/place name to lat/lng via Google Maps Geocoding API.",
    parameters: geocodeParams,
    execute: async (params, signal) => {
      const apiKey = assertConfigured(options.apiKey);
      const url = new URL("geocode/json", baseUrl);
      url.searchParams.set("address", params.address);
      url.searchParams.set("key", apiKey);
      if (params.language) url.searchParams.set("language", params.language);
      if (params.region) url.searchParams.set("region", params.region);

      const json = (await fetchJson(url, signal)) as {
        status?: unknown;
        error_message?: unknown;
        results?: unknown;
      };

      const status = typeof json.status === "string" ? json.status : "UNKNOWN";
      if (status !== "OK" && status !== "ZERO_RESULTS") {
        const errMsg =
          typeof json.error_message === "string" && json.error_message.trim()
            ? json.error_message.trim()
            : `status=${status}`;
        throw new Error(`Google Geocoding failed: ${errMsg}`);
      }

      const maxResults = params.maxResults ?? 3;
      const results = Array.isArray(json.results) ? json.results.slice(0, maxResults) : [];
      const picked = results
        .map((r) => {
          const formattedAddress = (r as { formatted_address?: unknown }).formatted_address;
          const placeId = (r as { place_id?: unknown }).place_id;
          const types = (r as { types?: unknown }).types;
          const location = pickLatLng((r as { geometry?: { location?: unknown } }).geometry?.location);
          return {
            formattedAddress: typeof formattedAddress === "string" ? formattedAddress : undefined,
            placeId: typeof placeId === "string" ? placeId : undefined,
            types: Array.isArray(types) ? types.filter((t) => typeof t === "string") : undefined,
            location,
          };
        })
        .filter((r) => r.location || r.formattedAddress || r.placeId);

      return { status, results: picked };
    },
  };

  const placesTextSearchParams = Type.Object({
    query: Type.String({ description: "Text query, e.g. 'pizza near People's Square'." }),
    location: Type.Optional(
      Type.Object({
        lat: Type.Number({ description: "Latitude" }),
        lng: Type.Number({ description: "Longitude" }),
      }),
    ),
    radiusMeters: Type.Optional(
      Type.Integer({
        description: "Search radius in meters (when location is provided). Optional.",
        minimum: 1,
        maximum: 50000,
      }),
    ),
    language: Type.Optional(Type.String({ description: "Language code (e.g. zh-CN). Optional." })),
    maxResults: Type.Optional(
      Type.Integer({ description: "Max results to return (1-10). Default 5.", minimum: 1, maximum: 10 }),
    ),
  });

  const placesTextSearchTool: McpTool<typeof placesTextSearchParams> = {
    name: "google_maps_places_text_search",
    description: "Search POIs by free-text query via Google Places Text Search API.",
    parameters: placesTextSearchParams,
    execute: async (params, signal) => {
      const apiKey = assertConfigured(options.apiKey);
      const url = new URL("place/textsearch/json", baseUrl);
      url.searchParams.set("query", params.query);
      url.searchParams.set("key", apiKey);
      if (params.language) url.searchParams.set("language", params.language);
      if (params.location) {
        url.searchParams.set("location", `${params.location.lat},${params.location.lng}`);
        if (params.radiusMeters) url.searchParams.set("radius", String(params.radiusMeters));
      }

      const json = (await fetchJson(url, signal)) as {
        status?: unknown;
        error_message?: unknown;
        results?: unknown;
      };
      const status = typeof json.status === "string" ? json.status : "UNKNOWN";
      if (status !== "OK" && status !== "ZERO_RESULTS") {
        const errMsg =
          typeof json.error_message === "string" && json.error_message.trim()
            ? json.error_message.trim()
            : `status=${status}`;
        throw new Error(`Google Places Text Search failed: ${errMsg}`);
      }

      const maxResults = params.maxResults ?? 5;
      const results = Array.isArray(json.results) ? json.results.slice(0, maxResults) : [];
      const picked = results
        .map((r) => {
          const name = (r as { name?: unknown }).name;
          const formattedAddress = (r as { formatted_address?: unknown }).formatted_address;
          const placeId = (r as { place_id?: unknown }).place_id;
          const rating = (r as { rating?: unknown }).rating;
          const userRatingsTotal = (r as { user_ratings_total?: unknown }).user_ratings_total;
          const priceLevel = (r as { price_level?: unknown }).price_level;
          const businessStatus = (r as { business_status?: unknown }).business_status;
          const location = pickLatLng((r as { geometry?: { location?: unknown } }).geometry?.location);
          return {
            name: typeof name === "string" ? name : undefined,
            formattedAddress: typeof formattedAddress === "string" ? formattedAddress : undefined,
            placeId: typeof placeId === "string" ? placeId : undefined,
            location,
            rating: typeof rating === "number" ? rating : undefined,
            userRatingsTotal: typeof userRatingsTotal === "number" ? userRatingsTotal : undefined,
            priceLevel: typeof priceLevel === "number" ? priceLevel : undefined,
            businessStatus: typeof businessStatus === "string" ? businessStatus : undefined,
          };
        })
        .filter((r) => r.name || r.placeId || r.location);

      return { status, results: picked };
    },
  };

  const directionsParams = Type.Object({
    origin: Type.String({
      description: "Origin as address or 'lat,lng' string.",
    }),
    destination: Type.String({
      description: "Destination as address or 'lat,lng' string.",
    }),
    mode: Type.Optional(
      Type.Union(
        [
          Type.Literal("driving"),
          Type.Literal("walking"),
          Type.Literal("bicycling"),
          Type.Literal("transit"),
        ],
        { description: "Travel mode. Default driving." },
      ),
    ),
    departureTime: Type.Optional(
      Type.Union([Type.Literal("now"), Type.Integer({ description: "Unix seconds timestamp." })], {
        description: "Departure time. Default now.",
      }),
    ),
    alternatives: Type.Optional(Type.Boolean({ description: "Whether to request alternatives. Default false." })),
  });

  const directionsTool: McpTool<typeof directionsParams> = {
    name: "google_maps_directions",
    description: "Compute route ETA and summary via Google Routes API.",
    parameters: directionsParams,
    execute: async (params, signal) => {
      const apiKey = assertConfigured(options.apiKey);
      const url = new URL("directions/v2:computeRoutes", routesBaseUrl);
      const mode = params.mode ?? "driving";
      const travelMode =
        mode === "walking"
          ? "WALK"
          : mode === "bicycling"
            ? "BICYCLE"
            : mode === "transit"
              ? "TRANSIT"
              : "DRIVE";

      const departureTime = params.departureTime;
      const shouldSetDeparture = travelMode === "DRIVE" || travelMode === "TRANSIT";

      const body: Record<string, unknown> = {
        origin: buildRoutesWaypoint(params.origin),
        destination: buildRoutesWaypoint(params.destination),
        travelMode,
        computeAlternativeRoutes: Boolean(params.alternatives),
      };

      if (shouldSetDeparture) {
        if (departureTime === "now" || departureTime === undefined) {
          // Routes API requires a future timestamp for traffic-aware routing.
          body.departureTime = new Date(Date.now() + 60_000).toISOString();
        } else if (typeof departureTime === "number") {
          body.departureTime = new Date(departureTime * 1000).toISOString();
        }
      }

      if (travelMode === "DRIVE") {
        body.routingPreference = "TRAFFIC_AWARE";
      }

      const res = await fetch(
        url,
        applyProxyDispatcher(
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "X-Goog-Api-Key": apiKey,
              "X-Goog-FieldMask":
                "routes.distanceMeters,routes.duration,routes.legs.distanceMeters,routes.legs.duration,routes.legs.startLocation,routes.legs.endLocation",
            },
            body: JSON.stringify(body),
            signal,
          },
          url,
        ),
      );

      const text = await res.text();
      let json: unknown;
      try {
        json = text ? (JSON.parse(text) as unknown) : null;
      } catch {
        throw new Error(`Google Routes API returned invalid JSON (HTTP ${res.status}).`);
      }

      if (!res.ok) {
        const errMsg =
          (json as { error?: { message?: unknown } })?.error?.message ?? text.slice(0, 300);
        throw new Error(
          `Google Routes failed (HTTP ${res.status}): ${typeof errMsg === "string" ? errMsg : "unknown"}`,
        );
      }

      const routes = Array.isArray((json as { routes?: unknown }).routes)
        ? ((json as { routes?: unknown }).routes as Array<{
            distanceMeters?: unknown;
            duration?: unknown;
            legs?: Array<{
              startLocation?: unknown;
              endLocation?: unknown;
              distanceMeters?: unknown;
              duration?: unknown;
            }>;
          }>)
        : [];

      const googleMapsUrl = new URL("https://www.google.com/maps/dir/");
      googleMapsUrl.searchParams.set("api", "1");
      googleMapsUrl.searchParams.set("origin", params.origin);
      googleMapsUrl.searchParams.set("destination", params.destination);
      googleMapsUrl.searchParams.set("travelmode", mode);

      if (routes.length === 0) {
        return {
          status: "ZERO_RESULTS",
          route: {
            summary: undefined,
            leg: undefined,
            googleMapsUrl: googleMapsUrl.toString(),
          },
        };
      }

      const first = routes[0];
      const leg = Array.isArray(first.legs) ? first.legs[0] : undefined;
      const distanceMeters =
        typeof leg?.distanceMeters === "number"
          ? leg.distanceMeters
          : typeof first.distanceMeters === "number"
            ? first.distanceMeters
            : undefined;
      const durationSeconds =
        parseDurationSeconds(leg?.duration) ?? parseDurationSeconds(first.duration);

      const pickedLeg = {
        startAddress: params.origin,
        endAddress: params.destination,
        startLocation: leg ? pickRoutesLatLng(leg.startLocation) : undefined,
        endLocation: leg ? pickRoutesLatLng(leg.endLocation) : undefined,
        distance:
          typeof distanceMeters === "number"
            ? {
                text: formatDistance(distanceMeters),
                meters: distanceMeters,
              }
            : undefined,
        duration:
          typeof durationSeconds === "number"
            ? {
                text: formatDuration(durationSeconds),
                seconds: durationSeconds,
              }
            : undefined,
      };

      return {
        status: "OK",
        route: {
          summary: undefined,
          leg: pickedLeg,
          googleMapsUrl: googleMapsUrl.toString(),
        },
      };
    },
  };

  return [geocodeTool, placesTextSearchTool, directionsTool];
}
