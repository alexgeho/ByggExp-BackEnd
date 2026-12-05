// Körjournal route control (owner 05.12, variant A): a trip order («Resa»)
// can carry a planned route «Från → Till» and an allowed deviation in km.
// The road is computed once, when the order is saved, and kept on the
// project as [lat, lng] points; the app checks the driver's GPS against it
// and reports leaving / coming back (shifts: trip-route-event).
//
// Routing: Google Routes API when GOOGLE_MAPS_API_KEY allows it, otherwise
// the public OSRM router; without either, no route is stored (the order is
// still saved — the trip just has no control).

export type LatLng = [number, number];

export type TripRoute = {
  toLocation: string;
  toLatitude: number;
  toLongitude: number;
  corridorKm: number;
  points: LatLng[];
  distanceKm: number;
  source: "google" | "osrm";
  computedAt: Date;
};

export const DEFAULT_CORRIDOR_KM = 2;
export const MAX_CORRIDOR_KM = 50;
// Keep the route small: a point where the road turns more than ~30 m from
// the straight line, at most 800 points (the app checks every fix).
const SIMPLIFY_TOLERANCE_M = 30;
const MAX_POINTS = 800;
const ROUTING_TIMEOUT_MS = 10_000;

const EARTH_RADIUS_M = 6371000;
const rad = (deg: number) => (deg * Math.PI) / 180;

const asText = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value) : "";
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export const corridorKmOf = (value: unknown): number => {
  const n = Number(asText(value).replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CORRIDOR_KM;
  return Math.min(MAX_CORRIDOR_KM, Math.round(n * 10) / 10);
};

// Google's encoded polyline → [lat, lng] points.
export function decodePolyline(encoded: string): LatLng[] {
  const points: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    for (const axis of [0, 1]) {
      let shift = 0;
      let result = 0;
      let byte: number;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && index < encoded.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta;
      else lng += delta;
    }
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

// Metres from p to the segment a–b on a local flat projection.
const segmentDistance = (p: LatLng, a: LatLng, b: LatLng) => {
  const k = Math.cos(rad(p[0])) * EARTH_RADIUS_M;
  const x = (v: LatLng) => rad(v[1]) * k;
  const y = (v: LatLng) => rad(v[0]) * EARTH_RADIUS_M;
  const dx = x(b) - x(a);
  const dy = y(b) - y(a);
  const len2 = dx * dx + dy * dy;
  const t =
    len2 > 0
      ? Math.max(
          0,
          Math.min(1, ((x(p) - x(a)) * dx + (y(p) - y(a)) * dy) / len2),
        )
      : 0;
  return Math.hypot(x(p) - (x(a) + t * dx), y(p) - (y(a) + t * dy));
};

// Douglas–Peucker, iterative (long routes would overflow a recursive one).
export function simplifyRoute(
  points: LatLng[],
  toleranceM = SIMPLIFY_TOLERANCE_M,
): LatLng[] {
  if (points.length <= 2) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!;
    let worst = -1;
    let worstAt = -1;
    for (let i = start + 1; i < end; i += 1) {
      const d = segmentDistance(points[i], points[start], points[end]);
      if (d > worst) {
        worst = d;
        worstAt = i;
      }
    }
    if (worst > toleranceM && worstAt > 0) {
      keep[worstAt] = 1;
      stack.push([start, worstAt], [worstAt, end]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

const round5 = (n: number) => Math.round(n * 1e5) / 1e5;

// Simplified until it fits MAX_POINTS, coordinates to ~1 m.
export function compactRoute(points: LatLng[]): LatLng[] {
  let tolerance = SIMPLIFY_TOLERANCE_M;
  let out = simplifyRoute(points, tolerance);
  while (out.length > MAX_POINTS) {
    tolerance *= 2;
    out = simplifyRoute(points, tolerance);
  }
  return out.map(([lat, lng]) => [round5(lat), round5(lng)] as LatLng);
}

type FetchLike = (
  url: string,
  init?: Record<string, unknown>,
) => Promise<{
  ok: boolean;
  json: () => Promise<unknown>;
}>;

type GoogleRoutesResponse = {
  routes?: Array<{
    distanceMeters?: number;
    polyline?: { encodedPolyline?: string };
  }>;
};
type OsrmResponse = {
  code?: string;
  routes?: Array<{
    distance?: number;
    geometry?: { coordinates?: number[][] };
  }>;
};

const withTimeout = async <T>(promise: Promise<T>): Promise<T | null> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ROUTING_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

async function googleRoute(
  from: LatLng,
  to: LatLng,
  apiKey: string,
  fetchFn: FetchLike,
): Promise<{ points: LatLng[]; distanceKm: number } | null> {
  const res = await fetchFn(
    "https://routes.googleapis.com/directions/v2:computeRoutes",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": "routes.distanceMeters,routes.polyline",
      },
      body: JSON.stringify({
        origin: {
          location: { latLng: { latitude: from[0], longitude: from[1] } },
        },
        destination: {
          location: { latLng: { latitude: to[0], longitude: to[1] } },
        },
        travelMode: "DRIVE",
      }),
    },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as GoogleRoutesResponse;
  const route = data?.routes?.[0];
  const encoded = route?.polyline?.encodedPolyline;
  if (!encoded) return null;
  return {
    points: decodePolyline(encoded),
    distanceKm: Math.round((Number(route?.distanceMeters) || 0) / 100) / 10,
  };
}

async function osrmRoute(
  from: LatLng,
  to: LatLng,
  fetchFn: FetchLike,
  userAgent: string,
): Promise<{ points: LatLng[]; distanceKm: number } | null> {
  const url = `https://router.project-osrm.org/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`;
  const res = await fetchFn(url, { headers: { "User-Agent": userAgent } });
  if (!res.ok) return null;
  const data = (await res.json()) as OsrmResponse;
  const route = data?.routes?.[0];
  const coords = route?.geometry?.coordinates;
  if (data?.code !== "Ok" || !Array.isArray(coords) || coords.length < 2)
    return null;
  return {
    points: coords.map((c) => [Number(c[1]), Number(c[0])] as LatLng),
    distanceKm: Math.round((Number(route?.distance) || 0) / 100) / 10,
  };
}

const validPoint = (lat: unknown, lng: unknown): LatLng | null => {
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  return [a, b];
};

// The road from → to, compacted; null when no router answers.
export async function computeTripRoute(
  input: {
    fromLatitude: unknown;
    fromLongitude: unknown;
    toLocation?: unknown;
    toLatitude: unknown;
    toLongitude: unknown;
    corridorKm?: unknown;
  },
  deps: {
    apiKey?: string;
    userAgent?: string;
    fetchFn?: FetchLike;
    log?: (message: string) => void;
  } = {},
): Promise<TripRoute | null> {
  const from = validPoint(input.fromLatitude, input.fromLongitude);
  const to = validPoint(input.toLatitude, input.toLongitude);
  if (!from || !to) return null;
  const fetchFn = deps.fetchFn || (globalThis.fetch as unknown as FetchLike);
  let found: { points: LatLng[]; distanceKm: number } | null = null;
  let source: TripRoute["source"] = "google";
  if (deps.apiKey) {
    found = await withTimeout(
      googleRoute(from, to, deps.apiKey, fetchFn).catch((error) => {
        deps.log?.(`Google route failed: ${errorText(error)}`);
        return null;
      }),
    );
  }
  if (!found) {
    source = "osrm";
    found = await withTimeout(
      osrmRoute(from, to, fetchFn, deps.userAgent || "ByggExp").catch(
        (error) => {
          deps.log?.(`OSRM route failed: ${errorText(error)}`);
          return null;
        },
      ),
    );
  }
  if (!found || found.points.length < 2) return null;
  return {
    toLocation: asText(input.toLocation).trim().slice(0, 300),
    toLatitude: to[0],
    toLongitude: to[1],
    corridorKm: corridorKmOf(input.corridorKm),
    points: compactRoute(found.points),
    distanceKm: found.distanceKm,
    source,
    computedAt: new Date(),
  };
}
