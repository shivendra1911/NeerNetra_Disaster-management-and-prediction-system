import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, proxyToBackend } from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";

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

  const sectorId = String(body.sector_id || "").trim();
  if (!sectorId) {
    return NextResponse.json(
      { success: false, error: "sector_id is required." },
      { status: 400, headers: corsHeaders }
    );
  }

  const state = getGlobalState();
  const sec = state.sectors[sectorId];
  const lat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : sec?.lat || 0;
  const lng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : sec?.lng || 0;
  const totalPhones = sec?.total_active_phones || Number(body.total_active_phones) || 3;
  const message =
    body.message ||
    `LANDSLIDE EVACUATION DIRECTIVE for ${sec?.sector_name || sectorId} — move to high ground immediately.`;
  const authorizedBy = body.authorized_by || "COMMAND_PORTAL_USAR";
  const nowIso = new Date().toISOString();

  if (sec) {
    sec.status = "CONFIRMED_LANDSLIDE";
    sec.confirmed_at = nowIso;
    sec.has_active_directive = true;
  }

  const directive = {
    id: `broad_landslide_${sectorId}`,
    type: "LANDSLIDE_1_3RD_CONSENSUS",
    severity: "CRITICAL",
    title: "LANDSLIDE EVACUATION DIRECTIVE",
    message,
    sector_id: sectorId,
    authorized_by: authorizedBy,
    status: "ACTIVE_SIREN",
    created_at: nowIso,
  };

  const existingDirIdx = state.directives.findIndex((d) => d.sector_id === sectorId);
  if (existingDirIdx >= 0) state.directives[existingDirIdx] = directive;
  else state.directives.push(directive);

  if (!global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__ = new Map();
  }
  global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set(sectorId, {
    zone_id: sectorId,
    zone_name: sec?.sector_name || sectorId,
    is_active: true,
    dispatched_at: nowIso,
    authorized_by: authorizedBy,
    target_devices_count: totalPhones,
    cell_broadcast_channels: ["CB-4370 (Govt Emergency Civic Alarm)", "CB-919 (NDRF Audio Alert)"],
    mobile_audio_action: "FORCE_MAX_VOLUME_EMERGENCY_SIREN_AND_VIBRATION",
    vibration_pattern: [1000, 400, 1000, 400, 1500],
    emergency_message: message,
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
          zone_name: sec?.sector_name || sectorId,
          action: "BROADCAST_ALL",
          message,
          created_at: nowIso,
        }),
      },
    ]);
  } catch {}

  proxyToBackend("/api/landslide/broadcast-directive", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      message: `Evacuation directive dispatched to sector ${sectorId}.`,
      directive,
    },
    { headers: corsHeaders }
  );
}
