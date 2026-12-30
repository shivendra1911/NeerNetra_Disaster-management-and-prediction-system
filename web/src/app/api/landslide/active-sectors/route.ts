import { NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  haversineMeters,
  computeLandslideThreshold,
} from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { resolveAreaName } from "@/lib/areaResolver";

export const dynamic = "force-dynamic";

const SECTOR_RADIUS_M = 2500;
const QUORUM_WINDOW_MS = 900_000; // 15 min consistent window
const ACTIVE_DEVICE_WINDOW_MS = 30 * 60_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

interface RawTremorRow {
  device_id: string;
  lat: number;
  lng: number;
  sector_id?: string;
  sector_name?: string;
  tremor_g: number;
  frequency_hz: number;
  total_active_hint: number;
  rowMs: number;
  created_at: string;
}

export async function GET() {
  // 1. Optional FastAPI backend when explicitly configured
  const backendData = await proxyToBackend<any>("/api/landslide/active-sectors");
  if (backendData && Array.isArray(backendData.sectors) && backendData.sectors.length > 0) {
    return NextResponse.json(backendData, { headers: corsHeaders });
  }

  // 2. Merge Supabase + in-memory sectors using consistent 15-min window & 2.5km haversine clustering
  const nowMs = Date.now();
  const cutoffIso = new Date(nowMs - QUORUM_WINDOW_MS).toISOString();
  const activeCutoffIso = new Date(nowMs - ACTIVE_DEVICE_WINDOW_MS).toISOString();
  const rows: RawTremorRow[] = [];
  const activeDevices: Array<{ id: string; lat: number; lng: number }> = [];
  const resetBySector = new Map<string, number>();
  let resetAllMs = 0;

  try {
    const [resetRes, lsRes, activeRes] = await Promise.all([
      supabase
        .from("sos_alerts")
        .select("created_at, notes")
        .eq("sos_type", "CIVIL_DEFENSE_SIREN")
        .eq("status", "HALTED_SIREN")
        .gte("created_at", activeCutoffIso)
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, notes, created_at")
        .eq("sos_type", "LANDSLIDE")
        .neq("status", "RESOLVED_SAFE")
        .gte("created_at", cutoffIso)
        .order("created_at", { ascending: false })
        .limit(300),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, sos_type")
        .gte("created_at", activeCutoffIso)
        .limit(500),
    ]);

    if (Array.isArray(resetRes.data)) {
      for (const r of resetRes.data) {
        const ms = Date.parse(r.created_at) || 0;
        try {
          const parsed = typeof r.notes === "string" ? JSON.parse(r.notes) : r.notes;
          if (parsed?.action === "RESET_ALL_LANDSLIDE") {
            if (ms > resetAllMs) resetAllMs = ms;
          } else if (parsed?.zone_id) {
            const z = String(parsed.zone_id);
            if (!resetBySector.has(z) || ms > (resetBySector.get(z) || 0)) {
              resetBySector.set(z, ms);
            }
          }
        } catch {}
      }
    }

    if (Array.isArray(lsRes.data)) {
      for (const row of lsRes.data) {
        const rowMs = Date.parse(row.created_at) || 0;
        if (resetAllMs > 0 && rowMs <= resetAllMs) continue;
        if (!isValidGps(row.lat, row.lng)) continue;
        let meta: any = {};
        try {
          if (row.notes) meta = typeof row.notes === "string" ? JSON.parse(row.notes) : row.notes;
        } catch {}
        const secId = meta?.sector_id ? String(meta.sector_id) : undefined;
        if (secId && (resetBySector.get(secId) || 0) >= rowMs) continue;
        const devId = String(row.device_id || "").trim();
        if (!devId) continue;

        rows.push({
          device_id: devId,
          lat: Number(row.lat),
          lng: Number(row.lng),
          sector_id: secId,
          sector_name: meta?.sector_name ? String(meta.sector_name) : undefined,
          tremor_g: Number(meta?.tremor_g) || 0.22,
          frequency_hz: Number(meta?.frequency_hz) || 18.5,
          total_active_hint: Number(meta?.total_active_phones) || 0,
          rowMs,
          created_at: row.created_at || new Date(rowMs).toISOString(),
        });
      }
    }

    if (Array.isArray(activeRes.data)) {
      for (const row of activeRes.data) {
        if (
          row.sos_type === "CIVIL_DEFENSE_SIREN" ||
          row.sos_type === "DTN_CACHE_CLEAR" ||
          row.sos_type === "COLLAPSE_DISPATCH"
        ) {
          continue;
        }
        const did = String(row.device_id || "").trim();
        if (!did || did.startsWith("ADMIN_") || !isValidGps(row.lat, row.lng)) continue;
        activeDevices.push({ id: did, lat: Number(row.lat), lng: Number(row.lng) });
      }
    }
  } catch {}

  const state = getGlobalState();
  const nowTs = nowMs / 1000;
  for (const sec of Object.values(state.sectors)) {
    const activeReports = (sec.reports || []).filter(
      (r) => nowTs - (r.timestamp_sec || nowTs) <= QUORUM_WINDOW_MS / 1000
    );
    for (const rep of activeReports) {
      const repMs = Math.round((rep.timestamp_sec || nowTs) * 1000);
      if (resetAllMs > 0 && repMs <= resetAllMs) continue;
      if ((resetBySector.get(sec.sector_id) || 0) >= repMs) continue;
      if (!isValidGps(sec.lat, sec.lng)) continue;
      rows.push({
        device_id: rep.device_uuid,
        lat: sec.lat,
        lng: sec.lng,
        sector_id: sec.sector_id,
        sector_name: sec.sector_name,
        tremor_g: rep.tremor_g,
        frequency_hz: rep.frequency_hz,
        total_active_hint: sec.total_active_phones || 0,
        rowMs: repMs,
        created_at: rep.received_at,
      });
    }
  }

  for (const c of (global as any).__NEERNETRA_CITIZENS__ || []) {
    if (c?.device_uuid && !String(c.device_uuid).startsWith("ADMIN_") && isValidGps(c.lat, c.lng)) {
      activeDevices.push({ id: String(c.device_uuid), lat: Number(c.lat), lng: Number(c.lng) });
    }
  }

  rows.sort((a, b) => a.rowMs - b.rowMs);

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
      const secId =
        row.sector_id ||
        `sector_${row.lat.toFixed(2).replace(/[.-]/g, "_")}_${row.lng.toFixed(2).replace(/[.-]/g, "_")}`;
      match = {
        sector_id: secId,
        sector_name: row.sector_name || resolveAreaName(row.lat, row.lng),
        latSum: 0,
        lngSum: 0,
        count: 0,
        devices: new Set(),
        maxTremorG: row.tremor_g,
        latestFreqHz: row.frequency_hz,
        firstAt: row.created_at,
        lastAt: row.created_at,
        totalActiveHint: row.total_active_hint || 0,
      };
      buckets.push(match);
    }

    match.latSum += row.lat;
    match.lngSum += row.lng;
    match.count += 1;
    match.devices.add(row.device_id);
    match.maxTremorG = Math.max(match.maxTremorG, row.tremor_g);
    match.latestFreqHz = row.frequency_hz;
    if (Date.parse(row.created_at) < Date.parse(match.firstAt)) match.firstAt = row.created_at;
    if (Date.parse(row.created_at) > Date.parse(match.lastAt)) match.lastAt = row.created_at;
    if (row.total_active_hint > match.totalActiveHint) match.totalActiveHint = row.total_active_hint;
  }

  const sectorsList = buckets.map((b) => {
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
    const memDirective = Boolean(state.sectors[b.sector_id]?.has_active_directive);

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
      has_active_directive: isConfirmed || memDirective,
    };
  });

  sectorsList.sort((a, b) => {
    const score = (s: typeof a) => {
      if (s.status === "CONFIRMED_LANDSLIDE") return 100 + s.reporting_count;
      if (s.status === "PENDING_QUORUM") return 50 + s.reporting_count;
      return 0;
    };
    return score(b) - score(a);
  });

  return NextResponse.json(
    {
      total_monitored_sectors: sectorsList.length,
      confirmed_landslides_count: sectorsList.filter((s) => s.status === "CONFIRMED_LANDSLIDE").length,
      sectors: sectorsList,
    },
    { headers: corsHeaders }
  );
}
