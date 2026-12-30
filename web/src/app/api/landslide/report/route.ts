import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  haversineMeters,
  computeLandslideThreshold,
  isCountableActiveDevice,
  normalizeSectorId,
} from "@/lib/sentinelState";
import { loadLandslideState, saveLandslideState } from "@/lib/sentinelStateStore";
import { isFirestoreConfigured, loadFirestoreStateDoc } from "@/lib/firestoreStore";
import { resolveAreaName } from "@/lib/areaResolver";
import { checkRateLimit } from "@/lib/security";
import { CitizenLocation } from "@/lib/types";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

export const dynamic = "force-dynamic";

declare global {
  var __NEERNETRA_MOBILE_SIREN_DISPATCHES__: Map<string, MobileSirenRecord> | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

const SECTOR_RADIUS_M = 2500;
const QUORUM_WINDOW_MS = 900_000; // 15 minutes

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
  // Accept both device_uuid and device_id (fixes native Android background service!)
  const deviceUuid =
    String(body.device_uuid || body.device_id || "").trim() ||
    `dev_ls_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tremorG = Number.isFinite(Number(body.tremor_g)) ? Number(body.tremor_g) : 0.22;
  const frequencyHz = Number.isFinite(Number(body.frequency_hz)) ? Number(body.frequency_hz) : 18.5;
  const durationS = Number.isFinite(Number(body.duration_s))
    ? Number(body.duration_s)
    : Number.isFinite(Number(body.duration_ms))
    ? Math.round(Number(body.duration_ms) / 1000)
    : 30;
  const isSimulated = Boolean(body.simulate) || !isCountableActiveDevice(deviceUuid);
  const nowMs = Date.now();
  const nowTs = nowMs / 1000;
  const nowIso = new Date(nowMs).toISOString();

  const persisted = await loadLandslideState(true);

  // Respect recent safe/cancel cooldown on real devices
  const devSafeAt = persisted.resolved_devices[deviceUuid] || 0;
  if (!isSimulated && devSafeAt > 0 && nowMs - devSafeAt < 10_000) {
    return NextResponse.json(
      { success: true, ignored: true, reason: "recent_safe_confirmation" },
      { headers: corsHeaders }
    );
  }

  // Prune old / reset rows
  const resetAllMs = persisted.reset_all_ms || 0;
  persisted.reports = (persisted.reports || []).filter((r) => {
    if (resetAllMs > 0 && r.row_ms <= resetAllMs) return false;
    if ((persisted.reset_by_sector[r.sector_id] || 0) >= r.row_ms) return false;
    if ((persisted.resolved_devices[r.device_id] || 0) >= r.row_ms) return false;
    return nowMs - r.row_ms <= QUORUM_WINDOW_MS;
  });

  // Spatial 2.5km matching prevents grid-border splits
  let matchedSectorId = body.sector_id ? normalizeSectorId(lat, lng, String(body.sector_id)) : "";
  if (!matchedSectorId) {
    for (const r of persisted.reports) {
      if (isValidGps(r.lat, r.lng) && haversineMeters(lat, lng, r.lat, r.lng) <= SECTOR_RADIUS_M) {
        matchedSectorId = r.sector_id;
        break;
      }
    }
  }
  const sectorId = matchedSectorId || normalizeSectorId(lat, lng);
  const sectorName = String(body.sector_name || "").trim() || resolveAreaName(lat, lng);

  // Deduplicate same device within sector
  persisted.reports = persisted.reports.filter(
    (r) => !(r.device_id === deviceUuid && (r.sector_id === sectorId || haversineMeters(lat, lng, r.lat, r.lng) <= SECTOR_RADIUS_M))
  );

  // Count unique devices in this sector within 15m
  const sectorDevices = new Set<string>([deviceUuid]);
  for (const r of persisted.reports) {
    if (r.sector_id === sectorId || haversineMeters(lat, lng, r.lat, r.lng) <= SECTOR_RADIUS_M) {
      sectorDevices.add(r.device_id);
    }
  }

  // Count genuine nearby active devices (excluding ADMIN_/PEER_/sim_/cleared DTN)
  const nearbyActiveIds = new Set<string>();
  for (const c of global.__NEERNETRA_CITIZENS__ || []) {
    if (
      !c.is_cached_dtn &&
      isCountableActiveDevice(c.device_uuid) &&
      isValidGps(c.lat, c.lng) &&
      haversineMeters(lat, lng, Number(c.lat), Number(c.lng)) <= SECTOR_RADIUS_M
    ) {
      nearbyActiveIds.add(c.device_uuid);
    }
  }
  if (isFirestoreConfigured()) {
    try {
      const dtn = await loadFirestoreStateDoc<{ entries?: any[]; clear_epoch_ms?: number }>("dtn_cache");
      const clearEp = Number(dtn.data?.clear_epoch_ms) || 0;
      for (const e of dtn.data?.entries || []) {
        if (
          e?.device_uuid &&
          e.captured_at_ms > clearEp &&
          nowMs - e.captured_at_ms <= 30 * 60_000 &&
          isCountableActiveDevice(e.device_uuid) &&
          isValidGps(e.lat, e.lng) &&
          haversineMeters(lat, lng, Number(e.lat), Number(e.lng)) <= SECTOR_RADIUS_M
        ) {
          nearbyActiveIds.add(String(e.device_uuid));
        }
      }
    } catch {}
  }
  for (const d of Array.from(sectorDevices)) nearbyActiveIds.add(d);

  const uniqueDevices = Array.from(sectorDevices);
  const suppliedActive = Number(body.total_active_phones || body.active_sector_nodes || 0);
  const totalPhones = Math.max(
    3,
    uniqueDevices.length,
    nearbyActiveIds.size,
    Number.isFinite(suppliedActive) ? Math.floor(suppliedActive) : 0
  );
  const quorumThreshold = computeLandslideThreshold(totalPhones);
  const isConfirmed = uniqueDevices.length >= quorumThreshold;
  const consensusRatioPercent = Math.round((uniqueDevices.length / totalPhones) * 1000) / 10;

  persisted.reports.push({
    device_id: deviceUuid,
    sector_id: sectorId,
    sector_name: sectorName,
    lat,
    lng,
    tremor_g: tremorG,
    frequency_hz: frequencyHz,
    duration_s: durationS,
    timestamp: nowIso,
    row_ms: nowMs,
    total_active_phones: totalPhones,
    simulated: isSimulated,
  });
  if (persisted.reset_by_sector[sectorId] && nowMs > persisted.reset_by_sector[sectorId]) {
    delete persisted.reset_by_sector[sectorId];
  }
  const savedOk = await saveLandslideState(persisted);

  const state = getGlobalState();
  const wasConfirmed = state.sectors[sectorId]?.status === "CONFIRMED_LANDSLIDE";
  state.sectors[sectorId] = {
    sector_id: sectorId,
    sector_name: sectorName,
    lat,
    lng,
    total_active_phones: totalPhones,
    quorum_threshold: quorumThreshold,
    status: isConfirmed ? "CONFIRMED_LANDSLIDE" : "PENDING_QUORUM",
    reporting_devices: uniqueDevices,
    reports: [
      ...(state.sectors[sectorId]?.reports || []).filter((r) => r.device_uuid !== deviceUuid),
      {
        id: `rep_${nowMs}_${deviceUuid.slice(-4)}`,
        device_uuid: deviceUuid,
        tremor_g: tremorG,
        frequency_hz: frequencyHz,
        duration_s: durationS,
        timestamp_sec: nowTs,
        received_at: nowIso,
      },
    ],
    first_detected_at: state.sectors[sectorId]?.first_detected_at || nowIso,
    last_report_at: nowIso,
    latest_tremor_g: Math.max(state.sectors[sectorId]?.latest_tremor_g || 0, tremorG),
    latest_frequency_hz: frequencyHz,
    confirmed_at: isConfirmed ? (state.sectors[sectorId]?.confirmed_at || nowIso) : null,
    has_active_directive: isConfirmed,
  };

  if (isConfirmed && !wasConfirmed) {
    const emergencyMessage = `LANDSLIDE CONFIRMED in ${sectorName} (${uniqueDevices.length}/${totalPhones} active phones, ${consensusRatioPercent}%) — evacuate to high ground.`;
    if (!global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
      global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__ = new Map();
    }
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set(sectorId, {
      zone_id: sectorId,
      zone_name: sectorName,
      is_active: true,
      dispatched_at: nowIso,
      authorized_by: "1/3rd Sector Quorum Consensus Engine",
      target_devices_count: totalPhones,
      cell_broadcast_channels: ["CB-4370 (Govt Emergency Civic Alarm)", "CB-919 (NDRF Audio Alert)"],
      mobile_audio_action: "FORCE_MAX_VOLUME_EMERGENCY_SIREN_AND_VIBRATION",
      vibration_pattern: [1000, 400, 1000, 400, 1500],
      emergency_message: emergencyMessage,
    });
  }

  proxyToBackend<any>("/api/landslide/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, device_uuid: deviceUuid, sector_id: sectorId }),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      sector_id: sectorId,
      sector_name: sectorName,
      status: state.sectors[sectorId].status,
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
      latest_tremor_g: state.sectors[sectorId].latest_tremor_g,
      supabase_persisted: savedOk,
    },
    { headers: corsHeaders }
  );
}
