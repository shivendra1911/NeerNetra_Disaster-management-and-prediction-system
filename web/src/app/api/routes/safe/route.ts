import { NextRequest, NextResponse } from "next/server";
import {
  buildDemGrid,
  buildNetwork,
  DemGrid,
  EDGE_UNDERPASS,
  findHighGround,
  FloodScenario,
  HazardBlock,
  HighGroundMode,
  Network,
  Point,
  sampleElevation,
  valid,
  walk,
} from "@/lib/walkingGraph";
import { isFirestoreConfigured, loadFirestoreStateDoc } from "@/lib/firestoreStore";
import type { PortalHazardZone } from "@/app/api/hazards/route";

export const dynamic = "force-dynamic";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

interface CachedArea {
  net: Network | null;
  dem: DemGrid | null;
  fetchedAtMs: number;
}

declare global {
  var __NEERNETRA_ROUTE_AREAS__: Map<string, CachedArea> | undefined;
}

const AREA_CACHE_TTL_MS = 10 * 60_000;
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter",
];

function areaKey(p: Point): string {
  // ~550m grid bucket so nearby citizens/taps reuse the same OSM + DEM fetch
  return `${(Math.round(p.lat * 200) / 200).toFixed(3)},${(Math.round(p.lng * 200) / 200).toFixed(3)}`;
}

async function fetchNetwork(p: Point): Promise<Network | null> {
  const center = { lat: +p.lat.toFixed(3), lng: +p.lng.toFixed(3) };
  const around = `(around:1500,${center.lat},${center.lng})`;
  const q =
    `[out:json][timeout:20];(` +
    `way${around}["highway"~"^(residential|unclassified|living_street|tertiary|secondary|footway|path|pedestrian|service|steps|track|cycleway)$"];` +
    `way${around}["waterway"~"^(river|stream|canal|drain|ditch)$"];` +
    `way${around}["natural"="water"];` +
    `way${around}["landuse"~"^(reservoir|basin)$"];` +
    `node${around}["emergency"="assembly_point"];` +
    `node${around}["amenity"~"^(shelter|community_centre|townhall|hospital|school|college|university)$"];` +
    `way${around}["amenity"~"^(shelter|community_centre|townhall|hospital|school|college|university)$"];` +
    `);(._;>;);out body center;`;
  const body = "data=" + encodeURIComponent(q);

  for (const base of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14_000);
    try {
      const r = await fetch(base, {
        method: "POST",
        body,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          Accept: "application/json,*/*",
          "User-Agent": "NeerNetra-EmergencyPortal/1.0 (flood-evacuation-routing)",
        },
        cache: "no-store",
      });
      if (!r.ok) continue;
      const json = await r.json();
      const net = buildNetwork(center, json);
      if (net.edges.length > 0) return net;
    } catch {
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function fetchDem(p: Point): Promise<DemGrid | null> {
  const rows = 9;
  const cols = 9;
  const dLat = 0.0165;
  const dLng = 0.0165 / Math.max(0.25, Math.cos((p.lat * Math.PI) / 180));
  const minLat = +(p.lat - dLat).toFixed(5);
  const maxLat = +(p.lat + dLat).toFixed(5);
  const minLng = +(p.lng - dLng).toFixed(5);
  const maxLng = +(p.lng + dLng).toFixed(5);

  const lats: string[] = [];
  const lngs: string[] = [];
  for (let r = 0; r < rows; r++) {
    const lat = minLat + (r / (rows - 1)) * (maxLat - minLat);
    for (let c = 0; c < cols; c++) {
      const lng = minLng + (c / (cols - 1)) * (maxLng - minLng);
      lats.push(lat.toFixed(5));
      lngs.push(lng.toFixed(5));
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9_000);
  try {
    const elevUrl = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(",")}&longitude=${lngs.join(",")}`;
    const er = await fetch(elevUrl, { signal: controller.signal, cache: "no-store" });
    if (!er.ok) return null;
    const ej = await er.json();
    const values: number[] = Array.isArray(ej?.elevation) ? ej.elevation.map(Number) : [];
    let rainMmHr: number | null = null;
    try {
      const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${p.lat.toFixed(4)}&longitude=${p.lng.toFixed(4)}&current=precipitation`;
      const wr = await fetch(wxUrl, { signal: controller.signal, cache: "no-store" });
      if (wr.ok) {
        const wj = await wr.json();
        const precip = Number(wj?.current?.precipitation);
        if (Number.isFinite(precip) && precip >= 0) rainMmHr = precip;
      }
    } catch {}
    return buildDemGrid(minLat, maxLat, minLng, maxLng, rows, cols, values, rainMmHr);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function getAreaData(p: Point): Promise<CachedArea> {
  if (!global.__NEERNETRA_ROUTE_AREAS__) {
    global.__NEERNETRA_ROUTE_AREAS__ = new Map();
  }
  const cache = global.__NEERNETRA_ROUTE_AREAS__;
  const key = areaKey(p);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.fetchedAtMs < AREA_CACHE_TTL_MS && hit.net) {
    return hit;
  }

  const [net, dem] = await Promise.all([fetchNetwork(p), fetchDem(p)]);
  const entry: CachedArea = { net, dem, fetchedAtMs: Date.now() };
  if (net) {
    if (cache.size >= 24) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
    cache.set(key, entry);
  }
  return entry;
}

async function loadActiveHazards(): Promise<HazardBlock[]> {
  if (!isFirestoreConfigured()) return [];
  const res = await loadFirestoreStateDoc<{ zones?: PortalHazardZone[] }>("hazards", false, 6000);
  const cutoff = Date.now() - 2 * 3_600_000;
  return (res.data?.zones || [])
    .filter((z) => z && Number.isFinite(z.lat) && Number.isFinite(z.lng) && z.updatedAt >= cutoff)
    .map((z) => ({
      lat: z.lat,
      lng: z.lng,
      radiusM: z.radiusM || 50,
      confirmed: Boolean(z.confirmed || (z.confirmCount || 0) >= 2),
    }));
}

async function handleRouteRequest(params: {
  lat: number;
  lng: number;
  destLat?: number;
  destLng?: number;
  mode: HighGroundMode | "point" | "overlay";
  scenario: FloodScenario;
  avoidFlood: boolean;
}) {
  const from: Point = { lat: params.lat, lng: params.lng };
  if (!valid(from)) {
    return NextResponse.json({ ok: false, error: "Valid lat and lng are required." }, { status: 400, headers: corsHeaders });
  }

  const [area, hazards] = await Promise.all([getAreaData(from), loadActiveHazards()]);
  const { net, dem } = area;
  if (!net) {
    return NextResponse.json(
      { ok: false, error: "OpenStreetMap road data temporarily unavailable for this sector." },
      { status: 503, headers: corsHeaders }
    );
  }

  const underpasses: Point[] = [];
  for (const [a, b, , flags = 0] of net.edges) {
    if (flags & EDGE_UNDERPASS) {
      const na = net.nodes[a];
      const nb = net.nodes[b];
      if (na && nb) {
        underpasses.push({ lat: (na.lat + nb.lat) / 2, lng: (na.lng + nb.lng) / 2 });
      }
    }
  }

  const basePayload = {
    ok: true,
    scenario: params.scenario,
    avoidFlood: params.avoidFlood,
    elevationM: dem ? sampleElevation(dem, from) : null,
    datumM: dem ? dem.datumM : null,
    rainMmHr: dem?.rainMmHr ?? null,
    demSource: dem?.source ?? null,
    edgeCount: net.edges.length,
    waterways: (net.waterways || []).slice(0, 120),
    underpasses: underpasses.slice(0, 40),
    havens: (net.havens || []).slice(0, 24),
    hazardCount: hazards.length,
  };

  if (params.mode === "overlay") {
    return NextResponse.json(basePayload, { headers: corsHeaders });
  }

  const effectiveHazards = params.avoidFlood ? hazards : [];
  const walkOpts = {
    dem,
    scenario: (params.avoidFlood ? params.scenario : "dry") as FloodScenario,
    maxSnapM: 600,
  };

  if (params.mode === "point" && Number.isFinite(params.destLat) && Number.isFinite(params.destLng)) {
    const dest: Point = { lat: Number(params.destLat), lng: Number(params.destLng) };
    const result = walk(net, from, dest, effectiveHazards, walkOpts);
    return NextResponse.json(
      {
        ...basePayload,
        dest,
        destLabel: "Target Point",
        route: result,
      },
      { headers: corsHeaders }
    );
  }

  const hgMode: HighGroundMode = params.mode === "peak" ? "peak" : "shelter";
  const found = findHighGround(net, from, effectiveHazards, dem, walkOpts.scenario, hgMode);
  if (!found) {
    return NextResponse.json(
      {
        ...basePayload,
        mode: hgMode,
        dest: null,
        destLabel: null,
        gainM: null,
        route: { line: [], message: "No reachable dry high-ground destination found within 1.5 km." },
      },
      { headers: corsHeaders }
    );
  }
  const route = walk(net, from, found.target, effectiveHazards, walkOpts);
  return NextResponse.json(
    {
      ...basePayload,
      mode: found.mode,
      dest: found.target,
      destLabel: found.label,
      gainM: found.gainM,
      route,
    },
    { headers: corsHeaders }
  );
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function GET(req: NextRequest) {
  const sp = new URL(req.url).searchParams;
  const lat = Number(sp.get("lat"));
  const lng = Number(sp.get("lng"));
  const destLat = sp.has("destLat") ? Number(sp.get("destLat")) : undefined;
  const destLng = sp.has("destLng") ? Number(sp.get("destLng")) : undefined;
  const rawMode = String(sp.get("mode") || "shelter").toLowerCase();
  const mode: HighGroundMode | "point" | "overlay" =
    rawMode === "peak" ? "peak" : rawMode === "point" ? "point" : rawMode === "overlay" ? "overlay" : "shelter";
  const rawScen = String(sp.get("scenario") || "rain").toLowerCase();
  const scenario: FloodScenario = rawScen === "dry" ? "dry" : rawScen === "flood" ? "flood" : "rain";
  const avoidFlood = sp.get("avoidFlood") !== "0" && sp.get("avoidFlood") !== "false";

  return handleRouteRequest({ lat, lng, destLat, destLng, mode, scenario, avoidFlood });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const lat = Number(body.lat ?? body.from?.lat);
    const lng = Number(body.lng ?? body.from?.lng);
    const destLat = body.destLat ?? body.to?.lat;
    const destLng = body.destLng ?? body.to?.lng;
    const rawMode = String(body.mode || (destLat !== undefined ? "point" : "shelter")).toLowerCase();
    const mode: HighGroundMode | "point" | "overlay" =
      rawMode === "peak" ? "peak" : rawMode === "point" ? "point" : rawMode === "overlay" ? "overlay" : "shelter";
    const rawScen = String(body.scenario || "rain").toLowerCase();
    const scenario: FloodScenario = rawScen === "dry" ? "dry" : rawScen === "flood" ? "flood" : "rain";
    const avoidFlood = body.avoidFlood !== false;
    return handleRouteRequest({
      lat,
      lng,
      destLat: destLat !== undefined ? Number(destLat) : undefined,
      destLng: destLng !== undefined ? Number(destLng) : undefined,
      mode,
      scenario,
      avoidFlood,
    });
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid request JSON." }, { status: 400, headers: corsHeaders });
  }
}
