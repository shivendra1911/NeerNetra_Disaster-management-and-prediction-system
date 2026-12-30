import { NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  haversineMeters,
  computeLandslideThreshold,
  isCountableActiveDevice,
  normalizeSectorId,
} from "@/lib/sentinelState";
import { loadLandslideState } from "@/lib/sentinelStateStore";
import { resolveAreaName } from "@/lib/areaResolver";

export const dynamic = "force-dynamic";

const SECTOR_RADIUS_M = 2500;
const QUORUM_WINDOW_MS = 900_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  const backendData = await proxyToBackend<any>("/api/landslide/active-sectors");
  if (backendData && Array.isArray(backendData.sectors) && backendData.sectors.length > 0) {
    return NextResponse.json(backendData, { headers: corsHeaders });
  }

  const nowMs = Date.now();
  const persisted = await loadLandslideState(false);
  const resetAllMs = persisted.reset_all_ms || 0;
  const resetBySector = persisted.reset_by_sector || {};
  const resolvedDevices = persisted.resolved_devices || {};

  const activeDevices: Array<{ id: string; lat: number; lng: number }> = [];
  for (const c of (global as any).__NEERNETRA_CITIZENS__ || []) {
    if (
      c?.device_uuid &&
      !c.is_cached_dtn &&
      isCountableActiveDevice(c.device_uuid) &&
      isValidGps(c.lat, c.lng)
    ) {
      activeDevices.push({ id: String(c.device_uuid), lat: Number(c.lat), lng: Number(c.lng) });
    }
  }

  const rows = (persisted.reports || [])
    .filter((r) => {
      if (resetAllMs > 0 && r.row_ms <= resetAllMs) return false;
      if ((resetBySector[r.sector_id] || 0) >= r.row_ms) return false;
      if ((resolvedDevices[r.device_id] || 0) >= r.row_ms) return false;
      if (nowMs - r.row_ms > QUORUM_WINDOW_MS) return false;
      return isValidGps(r.lat, r.lng);
    })
    .sort((a, b) => a.row_ms - b.row_ms);

  interface SectorBucket {
    sector_id: string;
    sector_name: string;
    latSum: number;
    lngSum: number;
    count: number;
    devices: Set<string>;
    maxTremorG: number;
    latestFreqHz: number;
    firstAt: string;
    lastAt: string;
    totalActiveHint: number;
  }

  const buckets: SectorBucket[] = [];
  for (const row of rows) {
    let match: SectorBucket | null = null;
    for (const b of buckets) {
      const cLat = b.latSum / b.count;
      const cLng = b.lngSum / b.count;
      if (
        (row.sector_id && b.sector_id === row.sector_id) ||
        haversineMeters(cLat, cLng, row.lat, row.lng) <= SECTOR_RADIUS_M
      ) {
        match = b;
        break;
      }
    }
    if (!match) {
      const secId = row.sector_id || normalizeSectorId(row.lat, row.lng);
      match = {
        sector_id: secId,
        sector_name: row.sector_name || resolveAreaName(row.lat, row.lng),
        latSum: 0,
        lngSum: 0,
        count: 0,
        devices: new Set(),
        maxTremorG: row.tremor_g,
        latestFreqHz: row.frequency_hz,
        firstAt: row.timestamp,
        lastAt: row.timestamp,
        totalActiveHint: row.total_active_phones || 0,
      };
      buckets.push(match);
    }
    match.latSum += row.lat;
    match.lngSum += row.lng;
    match.count += 1;
    match.devices.add(row.device_id);
    match.maxTremorG = Math.max(match.maxTremorG, row.tremor_g);
    match.latestFreqHz = row.frequency_hz;
    if (Date.parse(row.timestamp) < Date.parse(match.firstAt)) match.firstAt = row.timestamp;
    if (Date.parse(row.timestamp) > Date.parse(match.lastAt)) match.lastAt = row.timestamp;
    if ((row.total_active_phones || 0) > match.totalActiveHint) {
      match.totalActiveHint = row.total_active_phones || 0;
    }
  }

  const state = getGlobalState();
  const sectorsList = buckets
    .map((b) => {
      const lat = Number((b.latSum / b.count).toFixed(6));
      const lng = Number((b.lngSum / b.count).toFixed(6));
      const nearbyIds = new Set<string>(b.devices);
      for (const dev of activeDevices) {
        if (haversineMeters(lat, lng, dev.lat, dev.lng) <= SECTOR_RADIUS_M) {
          nearbyIds.add(dev.id);
        }
      }
      const reportingDevices = Array.from(b.devices);
      const totalPhones = Math.max(3, reportingDevices.length, nearbyIds.size, b.totalActiveHint);
      const threshold = computeLandslideThreshold(totalPhones);
      const isConfirmed = reportingDevices.length >= threshold;
      const isPending = reportingDevices.length > 0;
      return {
        sector_id: b.sector_id,
        sector_name: b.sector_name || resolveAreaName(lat, lng),
        lat,
        lng,
        total_active_phones: totalPhones,
        quorum_threshold: threshold,
        status: isConfirmed ? "CONFIRMED_LANDSLIDE" : isPending ? "PENDING_QUORUM" : "MONITORING",
        reporting_devices: reportingDevices,
        first_detected_at: b.firstAt,
        last_report_at: b.lastAt,
        latest_tremor_g: b.maxTremorG,
        latest_frequency_hz: b.latestFreqHz,
        confirmed_at: isConfirmed ? b.lastAt : null,
        reporting_count: reportingDevices.length,
        consensus_ratio_percent: Math.round((reportingDevices.length / totalPhones) * 1000) / 10,
        has_active_directive: isConfirmed,
      };
    })
    .sort((a, b) => {
      const score = (s: typeof a) =>
        s.status === "CONFIRMED_LANDSLIDE" ? 100 + s.reporting_count : s.status === "PENDING_QUORUM" ? 50 + s.reporting_count : 0;
      return score(b) - score(a);
    });

  state.sectors = {};
  for (const s of sectorsList) {
    state.sectors[s.sector_id] = { ...(s as any), reports: [] };
  }

  return NextResponse.json(
    {
      total_monitored_sectors: sectorsList.length,
      confirmed_landslides_count: sectorsList.filter((s) => s.status === "CONFIRMED_LANDSLIDE").length,
      sectors: sectorsList,
    },
    { headers: corsHeaders }
  );
}
