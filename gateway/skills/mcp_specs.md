# MCP Tool Contracts

## Conventions
- All inputs and outputs are JSON objects.
- Coordinates use WGS84: `lat` and `lng` as decimal degrees.
- Times use ISO 8601 with timezone offset, for example `2026-02-05T18:30:00-08:00`.
- Distances use meters; durations use seconds unless otherwise stated.
- Every response includes a top-level `status` and optional `error`.

### Response Envelope
```json
{
  "status": "ok",
  "data": {},
  "error": null,
  "meta": {
    "provider": "google_maps",
    "request_id": "string"
  }
}
```

### Error Shape
```json
{
  "status": "error",
  "data": null,
  "error": {
    "code": "INVALID_INPUT | NOT_FOUND | RATE_LIMIT | PROVIDER_ERROR | TIMEOUT",
    "message": "human readable",
    "retriable": true
  },
  "meta": {
    "provider": "mapbox",
    "request_id": "string"
  }
}
```

## Google Maps MCP

### `google_maps.geocode`
Convert address or place text to coordinates.

Input
```json
{
  "query": "string",
  "region": "US",
  "language": "en",
  "limit": 5
}
```

Output `data`
```json
{
  "candidates": [
    {
      "place_id": "string",
      "name": "string",
      "formatted_address": "string",
      "lat": 0.0,
      "lng": 0.0,
      "types": ["string"],
      "confidence": 0.0
    }
  ]
}
```

### `google_maps.reverse_geocode`
Convert coordinates to a human address.

Input
```json
{
  "lat": 0.0,
  "lng": 0.0,
  "language": "en"
}
```

Output `data`
```json
{
  "formatted_address": "string",
  "place_id": "string",
  "components": {
    "street": "string",
    "city": "string",
    "region": "string",
    "postal_code": "string",
    "country": "string"
  }
}
```

### `google_maps.places_search`
Search POIs by query and optional bias.

Input
```json
{
  "query": "pizza",
  "location": {"lat": 0.0, "lng": 0.0},
  "radius_m": 3000,
  "type": "restaurant",
  "open_now": false,
  "limit": 10
}
```

Output `data`
```json
{
  "places": [
    {
      "place_id": "string",
      "name": "string",
      "lat": 0.0,
      "lng": 0.0,
      "address": "string",
      "rating": 4.6,
      "price_level": 2,
      "is_open": true
    }
  ]
}
```

### `google_maps.route`
Compute routes and polylines.

Input
```json
{
  "origin": {"lat": 0.0, "lng": 0.0},
  "destination": {"lat": 0.0, "lng": 0.0},
  "travel_mode": "drive | transit | walk | bike",
  "depart_time": "2026-02-05T18:30:00-08:00",
  "arrive_time": null,
  "alternatives": true,
  "avoid": ["tolls", "highways"]
}
```

Output `data`
```json
{
  "routes": [
    {
      "summary": "string",
      "distance_m": 12000,
      "duration_s": 1800,
      "duration_in_traffic_s": 2100,
      "polyline": "string",
      "steps": [
        {"instruction": "string", "distance_m": 200, "duration_s": 60}
      ]
    }
  ]
}
```

### `google_maps.travel_time`
Get ETA for a single origin/destination.

Input
```json
{
  "origin": {"lat": 0.0, "lng": 0.0},
  "destination": {"lat": 0.0, "lng": 0.0},
  "travel_mode": "drive | transit | walk | bike",
  "depart_time": "2026-02-05T18:30:00-08:00"
}
```

Output `data`
```json
{
  "distance_m": 12000,
  "duration_s": 1800,
  "duration_in_traffic_s": 2100
}
```

## Mapbox MCP

### `mapbox.isochrone`
Generate isochrone polygons for equal-time reachability.

Input
```json
{
  "center": {"lat": 0.0, "lng": 0.0},
  "profile": "driving | walking | cycling",
  "contours_minutes": [15, 30, 45],
  "polygons": true
}
```

Output `data`
```json
{
  "features": [
    {
      "contour_minutes": 15,
      "geometry": {"type": "Polygon", "coordinates": []}
    }
  ]
}
```

### `mapbox.directions`
Backup routing if Google Maps is unavailable.

Input
```json
{
  "origin": {"lat": 0.0, "lng": 0.0},
  "destination": {"lat": 0.0, "lng": 0.0},
  "profile": "driving | walking | cycling",
  "alternatives": true
}
```

Output `data`
```json
{
  "routes": [
    {
      "distance_m": 12000,
      "duration_s": 1800,
      "geometry": {"type": "LineString", "coordinates": []}
    }
  ]
}
```

### `mapbox.static_map`
Create a map image or URL for sharing.

Input
```json
{
  "markers": [{"lat": 0.0, "lng": 0.0, "label": "A"}],
  "path": {"polyline": "string"},
  "width": 600,
  "height": 400,
  "zoom": 12
}
```

Output `data`
```json
{
  "image_url": "string"
}
```

## Weather MCP

### `weather.get_forecast`
Get point forecast for a time window.

Input
```json
{
  "location": {"lat": 0.0, "lng": 0.0},
  "start_time": "2026-02-05T18:00:00-08:00",
  "end_time": "2026-02-05T21:00:00-08:00",
  "units": "metric | imperial"
}
```

Output `data`
```json
{
  "summary": "string",
  "hourly": [
    {
      "time": "2026-02-05T19:00:00-08:00",
      "temp": 12,
      "precip_mm": 0.0,
      "wind_kph": 10,
      "condition": "clear"
    }
  ],
  "alerts": [
    {"title": "string", "severity": "minor | moderate | severe", "expires": "string"}
  ]
}
```
