import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  isValidGps,
  computeLandslideThreshold,
} from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { resolveAreaName } from "@/lib/areaResolver";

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
  const sectorId = String(body.sector_id || "").trim();

  if (body.reset || body.reset_all) {
    const nowIso = new Date().toISOString();
    const isResetAll = Boolean(body.reset_all);

    if (isResetAll) {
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
    } else if (sectorId && state.sectors[sectorId]) {
      delete state.sectors[sectorId];
      state.directives = state.directives.filter((d) => d.sector_id !== sectorId);
      if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.delete(sectorId);
      }
    }

    // Scope Supabase reset strictly to the target sector (via HALTED_SIREN watermark!)
    try {
      await supabase.from("sos_alerts").insert([
        {
          device_id: "ADMIN_SIREN_DISPATCH",
          lat: 0,
          lng: 0,
          sos_type: "CIVIL_DEFENSE_SIREN",
          status: "HALTED_SIREN",
          battery_level: 100,
          notes: JSON.stringify({
            zone_id: isResetAll ? "all_landslide_sectors" : sectorId,
            action: isResetAll ? "RESET_ALL_LANDSLIDE" : "HALT",
            halted_at: nowIso,
          }),
        },
      ]);
      if (isResetAll) {
        await supabase
          .from("sos_alerts")
          .update({ status: "RESOLVED_SAFE" })
          .eq("sos_type", "LANDSLIDE");
      }
    } catch {}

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

  const effSectorId =
    sectorId || `sector_${Number(lat).toFixed(2).replace(/[.-]/g, "_")}_${Number(lng).toFixed(2).replace(/[.-]/g, "_")}`;
  const effSectorName = String(body.sector_name || "").trim() || existingSec?.sector_name || resolveAreaName(Number(lat), Number(lng));
  const nowTs = Date.now() / 1000;
  const nowIso = new Date().toISOString();

  if (!state.sectors[effSectorId]) {
    state.sectors[effSectorId] = {
      sector_id: effSectorId,
      sector_name: effSectorName,
      lat: Number(lat),
      lng: Number(lng),
      total_active_phones: Math.max(3, Number(body.total_active_phones) || 3),
      quorum_threshold: computeLandslideThreshold(Math.max(3, Number(body.total_active_phones) || 3)),
      status: "MONITORING",
      reporting_devices: [],
      reports: [],
      first_detected_at: nowIso,
      last_report_at: nowIso,
      latest_tremor_g: 0.0,
      latest_frequency_hz: 0.0,
      confirmed_at: null,
      has_active_directive: false,
    };
  }

  const sec = state.sectors[effSectorId];
  const totalPhones = Math.max(3, Number(body.total_active_phones || sec.total_active_phones || 3));
  const threshold = computeLandslideThreshold(totalPhones);
  sec.total_active_phones = totalPhones;
  sec.quorum_threshold = threshold;

  const currentCount = sec.reporting_devices.length;
  const nextCount = Math.min(threshold, currentCount >= threshold ? 1 : currentCount + 1);
  const simDeviceId = `sim_ls_${effSectorId.slice(-6)}_${nextCount}`;
  const tremorG = Number((0.19 + nextCount * 0.02).toFixed(2));
  const freqHz = Number((18.1 + nextCount * 0.2).toFixed(1));

  if (!sec.reporting_devices.includes(simDeviceId)) {
    sec.reporting_devices.push(simDeviceId);
  }
  sec.reports = sec.reports.filter((r) => r.device_uuid !== simDeviceId);
  sec.reports.push({
    id: `sim_rep_${Date.now()}_${nextCount}`,
    device_uuid: simDeviceId,
    tremor_g: tremorG,
    frequency_hz: freqHz,
    duration_s: 30,
    timestamp_sec: nowTs,
    received_at: nowIso,
  });
  sec.latest_tremor_g = Math.max(sec.latest_tremor_g, tremorG);
  sec.latest_frequency_hz = freqHz;
  sec.last_report_at = nowIso;

  const isConfirmed = sec.reporting_devices.length >= threshold;
  sec.status = isConfirmed ? "CONFIRMED_LANDSLIDE" : "PENDING_QUORUM";
  sec.has_active_directive = isConfirmed;
  if (isConfirmed) sec.confirmed_at = nowIso;

  try {
    await supabase.from("sos_alerts").insert([
      {
        device_id: simDeviceId,
        lat: Number(lat),
        lng: Number(lng),
        sos_type: "LANDSLIDE",
        status: sec.status,
        battery_level: 85,
        notes: JSON.stringify({
          sector_id: effSectorId,
          sector_name: sec.sector_name,
          tremor_g: tremorG,
          frequency_hz: freqHz,
          duration_s: 30,
          total_active_phones: totalPhones,
          quorum_threshold: threshold,
          timestamp: nowIso,
        }),
      },
    ]);
  } catch {}

  let directiveEntry = null;
  if (isConfirmed) {
    directiveEntry = {
      id: `broad_landslide_${effSectorId}`,
      type: "LANDSLIDE_1_3RD_CONSENSUS",
      severity: "CRITICAL",
      title: "LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS",
      message: `LANDSLIDE CONFIRMED in ${sec.sector_name} (${sec.reporting_devices.length}/${totalPhones} active phones) — evacuate now.`,
      sector_id: effSectorId,
      sector_name: sec.sector_name,
      consensus_count: sec.reporting_devices.length,
      total_active_phones: totalPhones,
      quorum_threshold: threshold,
      status: "ACTIVE_SIREN",
      authorized_by: "THRESHOLD_QUORUM_ENGINE",
      created_at: nowIso,
    };
    const idx = state.directives.findIndex((d) => d.sector_id === effSectorId);
    if (idx >= 0) state.directives[idx] = directiveEntry;
    else state.directives.push(directiveEntry);
  }

  return NextResponse.json(
    {
      success: true,
      sector_id: effSectorId,
      status: sec.status,
      reporting_count: sec.reporting_devices.length,
      quorum_threshold: threshold,
      total_active_phones: totalPhones,
      is_confirmed: isConfirmed,
      directive: directiveEntry,
    },
    { headers: corsHeaders }
  );
}
