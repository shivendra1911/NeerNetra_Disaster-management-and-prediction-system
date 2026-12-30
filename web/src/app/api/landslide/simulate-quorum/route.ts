import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  computeLandslideThreshold,
  normalizeSectorId,
} from "@/lib/sentinelState";
import { loadLandslideState, saveLandslideState } from "@/lib/sentinelStateStore";
import { resolveAreaName } from "@/lib/areaResolver";

export const dynamic = "force-dynamic";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {}

  const state = getGlobalState();
  const rawSectorId = String(body.sector_id || "").trim();
  const sectorId = rawSectorId ? normalizeSectorId(0, 0, rawSectorId) : "";
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const persisted = await loadLandslideState(true);

  if (body.reset || body.reset_all) {
    const isResetAll = Boolean(body.reset_all);
    if (isResetAll) {
      persisted.reset_all_ms = nowMs;
      persisted.reports = [];
      persisted.reset_by_sector = {};
      state.sectors = {};
      state.directives = [];
      if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.forEach((rec, key) => {
          if (key.startsWith("sector_")) {
            rec.is_active = false;
            global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__!.set(key, rec);
          }
        });
      }
    } else if (sectorId) {
      persisted.reset_by_sector[sectorId] = nowMs;
      persisted.reports = persisted.reports.filter((r) => r.sector_id !== sectorId);
      delete state.sectors[sectorId];
      state.directives = state.directives.filter((d) => d.sector_id !== sectorId);
      if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.delete(sectorId);
      }
    }
    await saveLandslideState(persisted);

    proxyToBackend("/api/landslide/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sector_id: sectorId, reset: isResetAll }),
    }).catch(() => {});

    return NextResponse.json(
      {
        success: true,
        sector_id: sectorId || "ALL",
        status: "MONITORING",
        reporting_count: 0,
        message: isResetAll ? "All landslide sectors reset." : `Sector ${sectorId} reset.`,
      },
      { headers: corsHeaders }
    );
  }

  const existingSec = sectorId ? state.sectors[sectorId] : undefined;
  const lat = isValidGps(body.lat, body.lng) ? Number(body.lat) : existingSec?.lat;
  const lng = isValidGps(body.lat, body.lng) ? Number(body.lng) : existingSec?.lng;
  if (!isValidGps(lat, lng)) {
    return NextResponse.json(
      { success: false, error: "Valid GPS coordinates (lat, lng) or an active sector_id are required." },
      { status: 400, headers: corsHeaders }
    );
  }

  const effSectorId = sectorId || normalizeSectorId(Number(lat), Number(lng));
  const effSectorName = String(body.sector_name || "").trim() || existingSec?.sector_name || resolveAreaName(Number(lat), Number(lng));
  const totalPhones = Math.max(3, Number(body.total_active_phones || existingSec?.total_active_phones || 3));
  const threshold = computeLandslideThreshold(totalPhones);

  const existingReports = persisted.reports.filter(
    (r) =>
      r.sector_id === effSectorId &&
      nowMs - r.row_ms <= 900_000 &&
      r.row_ms > (persisted.reset_all_ms || 0) &&
      r.row_ms > (persisted.reset_by_sector[effSectorId] || 0)
  );
  const currentUnique = Array.from(new Set(existingReports.map((r) => r.device_id)));
  const nextIdx = currentUnique.length >= threshold ? 1 : currentUnique.length + 1;
  const simDeviceId = `sim_ls_${effSectorId.slice(-6)}_${nextIdx}`;
  const tremorG = Number((0.19 + nextIdx * 0.02).toFixed(2));
  const freqHz = Number((18.1 + nextIdx * 0.2).toFixed(1));

  persisted.reports = persisted.reports.filter((r) => !(r.sector_id === effSectorId && r.device_id === simDeviceId));
  persisted.reports.push({
    device_id: simDeviceId,
    sector_id: effSectorId,
    sector_name: effSectorName,
    lat: Number(lat),
    lng: Number(lng),
    tremor_g: tremorG,
    frequency_hz: freqHz,
    duration_s: 30,
    timestamp: nowIso,
    row_ms: nowMs,
    total_active_phones: totalPhones,
    simulated: true,
  });
  await saveLandslideState(persisted);

  const finalDevices = Array.from(new Set([...currentUnique, simDeviceId]));
  const isConfirmed = finalDevices.length >= threshold;

  state.sectors[effSectorId] = {
    sector_id: effSectorId,
    sector_name: effSectorName,
    lat: Number(lat),
    lng: Number(lng),
    total_active_phones: totalPhones,
    quorum_threshold: threshold,
    status: isConfirmed ? "CONFIRMED_LANDSLIDE" : "PENDING_QUORUM",
    reporting_devices: finalDevices,
    reports: [],
    first_detected_at: existingSec?.first_detected_at || nowIso,
    last_report_at: nowIso,
    latest_tremor_g: tremorG,
    latest_frequency_hz: freqHz,
    confirmed_at: isConfirmed ? nowIso : null,
    has_active_directive: isConfirmed,
  };

  let directiveEntry = null;
  if (isConfirmed) {
    directiveEntry = {
      id: `broad_landslide_${effSectorId}`,
      type: "LANDSLIDE_1_3RD_CONSENSUS",
      severity: "CRITICAL",
      title: "LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS",
      message: `LANDSLIDE CONFIRMED in ${effSectorName} (${finalDevices.length}/${totalPhones} active phones) — evacuate now.`,
      sector_id: effSectorId,
      sector_name: effSectorName,
      consensus_count: finalDevices.length,
      total_active_phones: totalPhones,
      quorum_threshold: threshold,
      status: "ACTIVE_SIREN",
      authorized_by: "THRESHOLD_QUORUM_ENGINE",
      created_at: nowIso,
    };
  }

  return NextResponse.json(
    {
      success: true,
      sector_id: effSectorId,
      status: state.sectors[effSectorId].status,
      reporting_count: finalDevices.length,
      quorum_threshold: threshold,
      total_active_phones: totalPhones,
      is_confirmed: isConfirmed,
      directive: directiveEntry,
    },
    { headers: corsHeaders }
  );
}
