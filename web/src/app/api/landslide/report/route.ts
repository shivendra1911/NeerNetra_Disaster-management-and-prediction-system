import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  haversineMeters,
  computeLandslideThreshold,
} from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { resolveAreaName } from "@/lib/areaResolver";
import { checkRateLimit } from "@/lib/security";
import { CitizenLocation } from "@/lib/types";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

declare global {
  var __NEERNETRA_MOBILE_SIREN_DISPATCHES__: Map<string, MobileSirenRecord> | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

const SECTOR_RADIUS_M = 2500;
const QUORUM_WINDOW_MS = 900_000; // 15 minutes
const ACTIVE_DEVICE_WINDOW_MS = 30 * 60_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const rateLimit = checkRateLimit(`landslide_${clientIp}`, 60, 60000);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many landslide reports. Please wait.", retry_after_sec: rateLimit.retryAfterSec },
      { status: 429, headers: corsHeaders }
    );
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: corsHeaders });
  }

  if (!isValidGps(body.lat, body.lng)) {
    return NextResponse.json(
      { error: "Valid GPS coordinates (lat, lng) are required for landslide tremor reporting." },
      { status: 400, headers: corsHeaders }
    );
  }

  const lat = Number(body.lat);
  const lng = Number(body.lng);
  const deviceUuid =
    String(body.device_uuid || "").trim() ||
    `dev_ls_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tremorG = Number.isFinite(Number(body.tremor_g)) ? Number(body.tremor_g) : 0.22;
  const frequencyHz = Number.isFinite(Number(body.frequency_hz)) ? Number(body.frequency_hz) : 18.5;
  const durationS = Number.isFinite(Number(body.duration_s)) ? Number(body.duration_s) : 30;
  const nowMs = Date.now();
  const nowTs = nowMs / 1000;
  const nowIso = new Date(nowMs).toISOString();

  const state = getGlobalState();

  // 1. Find existing nearby sector within 2.5km (avoids grid-line splits!)
  let matchedSectorId: string | null = body.sector_id ? String(body.sector_id).trim() : null;
  if (!matchedSectorId) {
    for (const [sid, s] of Object.entries(state.sectors)) {
      if (isValidGps(s.lat, s.lng) && haversineMeters(s.lat, s.lng, lat, lng) <= SECTOR_RADIUS_M) {
        matchedSectorId = sid;
        break;
      }
    }
  }

  // 2. Query recent Supabase LANDSLIDE rows + reset markers + active nearby devices
  const deviceSet = new Set<string>([deviceUuid]);
  const nearbyActiveIds = new Set<string>([deviceUuid]);
  const resetBySector = new Map<string, number>();
  let resetAllMs = 0;

  try {
    const windowCutoffIso = new Date(nowMs - QUORUM_WINDOW_MS).toISOString();
    const activeCutoffIso = new Date(nowMs - ACTIVE_DEVICE_WINDOW_MS).toISOString();
    const [resetRes, tremorRes, activeRes] = await Promise.all([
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
        .gte("created_at", windowCutoffIso)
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

    if (Array.isArray(tremorRes.data)) {
      for (const row of tremorRes.data) {
        const rowMs = Date.parse(row.created_at) || 0;
        if (resetAllMs > 0 && rowMs <= resetAllMs) continue;
        if (!isValidGps(row.lat, row.lng)) continue;
        let meta: any = {};
        try {
          if (row.notes) meta = typeof row.notes === "string" ? JSON.parse(row.notes) : row.notes;
        } catch {}
        const rowSecId = meta?.sector_id ? String(meta.sector_id) : "";
        const sectorResetMs = rowSecId ? resetBySector.get(rowSecId) || 0 : 0;
        if (sectorResetMs > 0 && rowMs <= sectorResetMs) continue;
        if (matchedSectorId && (resetBySector.get(matchedSectorId) || 0) >= rowMs) continue;

        const sameSpatialSector = haversineMeters(lat, lng, Number(row.lat), Number(row.lng)) <= SECTOR_RADIUS_M;
        const sameExplicitId = Boolean(matchedSectorId && rowSecId === matchedSectorId);
        if (!sameSpatialSector && !sameExplicitId) continue;

        if (!matchedSectorId && rowSecId) matchedSectorId = rowSecId;
        if (row.device_id) {
          deviceSet.add(String(row.device_id));
          nearbyActiveIds.add(String(row.device_id));
        }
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
        if (haversineMeters(lat, lng, Number(row.lat), Number(row.lng)) <= SECTOR_RADIUS_M) {
          nearbyActiveIds.add(did);
        }
      }
    }
  } catch {}

  const sectorId =
    matchedSectorId ||
    `sector_${lat.toFixed(2).replace(/[.-]/g, "_")}_${lng.toFixed(2).replace(/[.-]/g, "_")}`;
  const sectorName = String(body.sector_name || "").trim() || resolveAreaName(lat, lng);

  // Merge in-memory live citizens within 2.5km
  for (const c of global.__NEERNETRA_CITIZENS__ || []) {
    if (c?.device_uuid && isValidGps(c.lat, c.lng) && haversineMeters(lat, lng, Number(c.lat), Number(c.lng)) <= SECTOR_RADIUS_M) {
      if (!String(c.device_uuid).startsWith("ADMIN_")) nearbyActiveIds.add(String(c.device_uuid));
    }
  }

  if (!state.sectors[sectorId]) {
    state.sectors[sectorId] = {
      sector_id: sectorId,
      sector_name: sectorName,
      lat,
      lng,
      total_active_phones: 3,
      quorum_threshold: 2,
      status: "MONITORING",
      reporting_devices: [],
      reports: [],
      first_detected_at: nowIso,
      last_report_at: nowIso,
      latest_tremor_g: tremorG,
      latest_frequency_hz: frequencyHz,
      confirmed_at: null,
      has_active_directive: false,
    };
  }

  const sec = state.sectors[sectorId];
  sec.reports = (sec.reports || []).filter((r) => nowTs - r.timestamp_sec <= QUORUM_WINDOW_MS / 1000);
  // Deduplicate same device within sector (prevents single-phone spam inflating quorum!)
  sec.reports = sec.reports.filter((r) => r.device_uuid !== deviceUuid);
  sec.reports.push({
    id: `rep_${nowMs}_${deviceUuid.slice(-4)}`,
    device_uuid: deviceUuid,
    tremor_g: tremorG,
    frequency_hz: frequencyHz,
    duration_s: durationS,
    timestamp_sec: nowTs,
    received_at: nowIso,
  });
  for (const r of sec.reports) deviceSet.add(r.device_uuid);

  const uniqueDevices = Array.from(deviceSet);
  const suppliedActive = Number(body.total_active_phones || body.active_sector_nodes || 0);
  const totalPhones = Math.max(
    3,
    uniqueDevices.length,
    nearbyActiveIds.size,
    Number.isFinite(suppliedActive) ? suppliedActive : 0
  );
  const quorumThreshold = computeLandslideThreshold(totalPhones);

  sec.sector_name = sectorName;
  sec.lat = lat;
  sec.lng = lng;
  sec.first_detected_at = sec.first_detected_at || nowIso;
  sec.last_report_at = nowIso;
  sec.latest_tremor_g = Math.max(sec.latest_tremor_g || 0, tremorG);
  sec.latest_frequency_hz = frequencyHz;
  sec.reporting_devices = uniqueDevices;
  sec.total_active_phones = totalPhones;
  sec.quorum_threshold = quorumThreshold;

  const isConfirmed = uniqueDevices.length >= quorumThreshold;
  const consensusRatioPercent = Math.round((uniqueDevices.length / totalPhones) * 1000) / 10;
  const emergencyMessage = `LANDSLIDE CONFIRMED in ${sectorName} (${uniqueDevices.length}/${totalPhones} active phones, ${consensusRatioPercent}%) — evacuate to high ground.`;

  if (isConfirmed) {
    sec.status = "CONFIRMED_LANDSLIDE";
    if (!sec.confirmed_at) sec.confirmed_at = nowIso;
    sec.has_active_directive = true;

    if (!global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
      global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__ = new Map();
    }
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set(sectorId, {
      zone_id: sectorId,
      zone_name: sec.sector_name,
      is_active: true,
      dispatched_at: nowIso,
      authorized_by: "1/3rd Sector Quorum Consensus Engine",
      target_devices_count: totalPhones,
      cell_broadcast_channels: ["CB-4370 (Govt Emergency Civic Alarm)", "CB-919 (NDRF Audio Alert)"],
      mobile_audio_action: "FORCE_MAX_VOLUME_EMERGENCY_SIREN_AND_VIBRATION",
      vibration_pattern: [1000, 400, 1000, 400, 1500],
      emergency_message: emergencyMessage,
    });

    try {
      await supabase.from("sos_alerts").insert([
        {
          device_id: "ADMIN_SIREN_DISPATCH",
          lat,
          lng,
          sos_type: "CIVIL_DEFENSE_SIREN",
          status: "ACTIVE_SIREN",
          battery_level: 100,
          notes: JSON.stringify({
            zone_id: sectorId,
            zone_name: sec.sector_name,
            action: "BROADCAST_ALL",
            message: emergencyMessage,
            created_at: nowIso,
          }),
        },
      ]);
    } catch {}
  } else {
    sec.status = "PENDING_QUORUM";
    sec.has_active_directive = false;
  }

  // Persist SINGLE canonical LANDSLIDE row to Supabase with dynamic counts inside notes
  let supabasePersisted = false;
  try {
    const { error } = await supabase.from("sos_alerts").insert([
      {
        device_id: deviceUuid,
        lat,
        lng,
        sos_type: "LANDSLIDE",
        status: isConfirmed ? "CONFIRMED_LANDSLIDE" : "PENDING_QUORUM",
        battery_level: Number.isFinite(Number(body.battery_pct)) ? Number(body.battery_pct) : 85,
        notes: JSON.stringify({
          sector_id: sectorId,
          sector_name: sec.sector_name,
          tremor_g: tremorG,
          frequency_hz: frequencyHz,
          duration_s: durationS,
          total_active_phones: totalPhones,
          quorum_threshold: quorumThreshold,
          timestamp: nowIso,
        }),
      },
    ]);
    supabasePersisted = !error;
  } catch {}

  proxyToBackend<any>("/api/landslide/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      sector_id: sectorId,
      sector_name: sec.sector_name,
      status: sec.status,
      reporting_count: uniqueDevices.length,
      tremor_device_count: uniqueDevices.length,
      reporting_devices: uniqueDevices,
      quorum_threshold: quorumThreshold,
      total_active_phones: totalPhones,
      consensus_ratio_percent: consensusRatioPercent,
      quorum_reached: isConfirmed,
      is_confirmed: isConfirmed,
      directive_broadcast_active: isConfirmed,
      latest_frequency_hz: frequencyHz,
      latest_tremor_g: sec.latest_tremor_g,
      supabase_persisted: supabasePersisted,
    },
    { headers: corsHeaders }
  );
}
