import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, proxyToBackend, computeLandslideThreshold, normalizeSectorId } from "@/lib/sentinelState";
import { loadLandslideState, saveLandslideState } from "@/lib/sentinelStateStore";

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

  const rawSectorId = String(body.sector_id || "").trim();
  const sectorId = rawSectorId ? normalizeSectorId(0, 0, rawSectorId) : "";
  const deviceUuid = String(body.device_uuid || body.device_id || "").trim();
  const cancelSector = Boolean(body.cancel_sector);
  const resetAll = Boolean(body.reset || body.reset_all);

  if (!resetAll && !sectorId && !deviceUuid) {
    return NextResponse.json(
      { success: false, error: "sector_id, device_uuid, or reset=true is required." },
      { status: 400, headers: corsHeaders }
    );
  }

  const nowMs = Date.now();
  const persisted = await loadLandslideState(true);
  const affectedSectors = new Set<string>();

  if (resetAll) {
    persisted.reset_all_ms = nowMs;
    persisted.reports = [];
    persisted.reset_by_sector = {};
  } else {
    if (deviceUuid) {
      persisted.resolved_devices[deviceUuid] = nowMs;
      for (const r of persisted.reports) {
        if (r.device_id === deviceUuid && r.sector_id) affectedSectors.add(r.sector_id);
      }
      persisted.reports = persisted.reports.filter((r) => r.device_id !== deviceUuid);
    }
    if (sectorId && (cancelSector || !deviceUuid)) {
      persisted.reset_by_sector[sectorId] = nowMs;
      persisted.reports = persisted.reports.filter((r) => r.sector_id !== sectorId);
      affectedSectors.add(sectorId);
    } else if (cancelSector && deviceUuid) {
      for (const sid of Array.from(affectedSectors)) {
        persisted.reset_by_sector[sid] = nowMs;
        persisted.reports = persisted.reports.filter((r) => r.sector_id !== sid);
      }
    }
  }

  const savedOk = await saveLandslideState(persisted);

  const state = getGlobalState();
  if (resetAll) {
    state.sectors = {};
    state.directives = [];
  } else {
    for (const sid of Array.from(affectedSectors)) {
      if (cancelSector || !deviceUuid) {
        delete state.sectors[sid];
        state.directives = state.directives.filter((d) => d.sector_id !== sid);
      } else if (state.sectors[sid]) {
        const sec = state.sectors[sid];
        sec.reporting_devices = sec.reporting_devices.filter((d) => d !== deviceUuid);
        sec.reports = (sec.reports || []).filter((r) => r.device_uuid !== deviceUuid);
        const thr = computeLandslideThreshold(sec.total_active_phones || 3);
        if (sec.reporting_devices.length === 0) {
          delete state.sectors[sid];
        } else if (sec.reporting_devices.length < thr) {
          sec.status = "PENDING_QUORUM";
          sec.has_active_directive = false;
          sec.confirmed_at = null;
        }
      }
    }
  }

  if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.forEach((rec, key) => {
      if ((resetAll && key.startsWith("sector_")) || affectedSectors.has(key)) {
        const sec = state.sectors[key];
        if (resetAll || !sec || sec.status !== "CONFIRMED_LANDSLIDE") {
          rec.is_active = false;
          global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__!.set(key, rec);
        }
      }
    });
  }

  proxyToBackend("/api/landslide/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      sector_id: sectorId || "ALL",
      affected_sectors: Array.from(affectedSectors),
      persisted: savedOk,
      message: resetAll ? "All landslide sectors reset." : "Landslide alert cancelled cleanly.",
    },
    { headers: corsHeaders }
  );
}
