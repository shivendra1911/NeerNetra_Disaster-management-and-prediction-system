import * as FS from 'expo-file-system/legacy';
import {buildDemGrid, buildNetwork, DemGrid, Network, Point, valid} from './walkingGraph';

const STREETS_PATH = FS.documentDirectory + 'streets-2.json';
const TILE_DIR = FS.documentDirectory + 'offline_tiles/';
const TILE_META_PATH = TILE_DIR + 'meta.json';
const DEM_PATH = TILE_DIR + 'dem.json';

export interface OfflineTileMeta {
  center: Point;
  at: number;
  count: number;
  zooms: number[];
  source: string;
}

export const OFFLINE_TILE_ROOT_URI = TILE_DIR.replace(/\/$/, '');

function latLngToTile(lat: number, lng: number, z: number): {x: number; y: number} {
  const n = Math.pow(2, z);
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clampedLat * Math.PI) / 180;
  const x = Math.floor(((lng + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
  return {
    x: Math.max(0, Math.min(n - 1, x)),
    y: Math.max(0, Math.min(n - 1, y)),
  };
}

export async function cachedNetwork(): Promise<Network | null> {
  try {
    const n = JSON.parse(await FS.readAsStringAsync(STREETS_PATH));
    return valid(n.center) && Number.isFinite(n.at) && n.edges?.length && n.nodes && Array.isArray(n.assembly)
      ? n
      : null;
  } catch {
    return null;
  }
}

export async function cachedTileMeta(): Promise<OfflineTileMeta | null> {
  try {
    const m = JSON.parse(await FS.readAsStringAsync(TILE_META_PATH));
    return valid(m.center) && Number.isFinite(m.count) && m.count > 0 ? (m as OfflineTileMeta) : null;
  } catch {
    return null;
  }
}

export async function cachedDem(): Promise<DemGrid | null> {
  try {
    const d = JSON.parse(await FS.readAsStringAsync(DEM_PATH));
    return d && Array.isArray(d.values) && d.values.length === d.rows * d.cols && Number.isFinite(d.datumM)
      ? (d as DemGrid)
      : null;
  } catch {
    return null;
  }
}

/**
 * Fetches a 9x9 Copernicus GLO-90 elevation grid (~3.6 km span) plus current rainfall
 * in two lightweight, key-free Open-Meteo requests and caches them locally for offline routing.
 */
export async function saveDemGrid(p: Point): Promise<DemGrid | null> {
  if (!valid(p)) return null;
  const rows = 9;
  const cols = 9;
  const dLat = 0.0165; // ~1.83 km radius N-S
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
  const t = setTimeout(() => controller.abort(), 12000);
  try {
    const elevUrl = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lngs.join(',')}`;
    const er = await fetch(elevUrl, {signal: controller.signal});
    if (!er.ok) return null;
    const ej = await er.json();
    const values: number[] = Array.isArray(ej?.elevation) ? ej.elevation.map(Number) : [];

    // Optional live precipitation for automatic Rain/Dry mode
    let rainMmHr: number | null = null;
    try {
      const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${p.lat.toFixed(4)}&longitude=${p.lng.toFixed(4)}&current=precipitation`;
      const wr = await fetch(wxUrl, {signal: controller.signal});
      if (wr.ok) {
        const wj = await wr.json();
        const precip = Number(wj?.current?.precipitation);
        if (Number.isFinite(precip) && precip >= 0) rainMmHr = precip;
      }
    } catch {}

    const grid = buildDemGrid(minLat, maxLat, minLng, maxLng, rows, cols, values, rainMmHr);
    if (!grid) return null;
    await FS.makeDirectoryAsync(TILE_DIR, {intermediates: true});
    await FS.writeAsStringAsync(DEM_PATH + '.tmp', JSON.stringify(grid));
    await FS.moveAsync({from: DEM_PATH + '.tmp', to: DEM_PATH});
    return grid;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function saveNetwork(p: Point): Promise<Network> {
  const center = {lat: +p.lat.toFixed(3), lng: +p.lng.toFixed(3)};
  const around = `(around:1500,${center.lat},${center.lng})`;
  const q =
    `[out:json][timeout:25];(` +
    `way${around}["highway"~"^(residential|unclassified|living_street|tertiary|secondary|footway|path|pedestrian|service|steps|track|cycleway)$"];` +
    `way${around}["waterway"~"^(river|stream|canal|drain|ditch)$"];` +
    `way${around}["natural"="water"];` +
    `way${around}["landuse"~"^(reservoir|basin)$"];` +
    `node${around}["emergency"="assembly_point"];` +
    `node${around}["amenity"~"^(shelter|community_centre|townhall|hospital|school|college|university)$"];` +
    `way${around}["amenity"~"^(shelter|community_centre|townhall|hospital|school|college|university)$"];` +
    `);(._;>;);out body center;`;
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.openstreetmap.fr/api/interpreter',
    'https://lz4.overpass-api.de/api/interpreter',
  ];
  const body = 'data=' + encodeURIComponent(q);
  let lastErr: unknown = Error('Map servers unavailable');
  for (const base of endpoints) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 25000);
    try {
      const r = await fetch(base, {
        method: 'POST',
        body,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          Accept: 'application/json,*/*',
          'User-Agent': 'NeerNetra-EmergencyApp/1.0 (offline-safety-routing)',
        },
      });
      if (!r.ok) {
        lastErr = Error('Map server returned ' + r.status);
        continue;
      }
      const net = buildNetwork(center, await r.json());
      await FS.writeAsStringAsync(STREETS_PATH + '.tmp', JSON.stringify(net));
      await FS.moveAsync({from: STREETS_PATH + '.tmp', to: STREETS_PATH});
      return net;
    } catch (e) {
      lastErr = e;
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr;
}

/** Downloads real raster terrain/topo tiles around `p` (~2-4 km, z12-z15) for true offline display anywhere. */
export async function saveOfflineTiles(
  p: Point,
  onProgress?: (done: number, total: number) => void
): Promise<{saved: number; failed: number; meta: OfflineTileMeta | null}> {
  if (!valid(p)) throw Error('Valid GPS location required');
  const specs: Array<{z: number; r: number}> = [
    {z: 12, r: 0},
    {z: 13, r: 1},
    {z: 14, r: 1},
    {z: 15, r: 2},
  ];
  const jobs: Array<{z: number; x: number; y: number}> = [];
  for (const {z, r} of specs) {
    const c = latLngToTile(p.lat, p.lng, z);
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        jobs.push({z, x: c.x + dx, y: c.y + dy});
      }
    }
  }

  let saved = 0;
  let failed = 0;
  let done = 0;
  const total = jobs.length;
  const conc = 4;

  const downloadOne = async (job: {z: number; x: number; y: number}) => {
    const dir = `${TILE_DIR}${job.z}/${job.x}/`;
    const file = `${dir}${job.y}.png`;
    const url = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/${job.z}/${job.y}/${job.x}`;
    try {
      await FS.makeDirectoryAsync(dir, {intermediates: true});
      const res = await FS.downloadAsync(url, file);
      if (res.status >= 200 && res.status < 300) {
        saved++;
      } else {
        failed++;
        try {
          await FS.deleteAsync(file, {idempotent: true});
        } catch {}
      }
    } catch {
      failed++;
    } finally {
      done++;
      onProgress?.(done, total);
    }
  };

  for (let i = 0; i < jobs.length; i += conc) {
    await Promise.all(jobs.slice(i, i + conc).map(downloadOne));
  }

  let meta: OfflineTileMeta | null = null;
  if (saved > 0) {
    meta = {
      center: {lat: +p.lat.toFixed(4), lng: +p.lng.toFixed(4)},
      at: Date.now(),
      count: saved,
      zooms: specs.map((s) => s.z),
      source: 'Esri World Topo',
    };
    await FS.makeDirectoryAsync(TILE_DIR, {intermediates: true});
    await FS.writeAsStringAsync(TILE_META_PATH, JSON.stringify(meta));
  }
  return {saved, failed, meta};
}
