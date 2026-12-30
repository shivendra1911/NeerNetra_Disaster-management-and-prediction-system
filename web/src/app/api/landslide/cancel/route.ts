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
  const resetAll = Boolean(body.reset || body.reset_all);
  if (!resetAll && !sectorId) {
    return NextResponse.json(
      { success: false, error: "sector_id or reset=true is required." },
      { status: 400, headers: corsHeaders }
    );
  }

  const state = getGlobalState();
  const nowIso = new Date().toISOString();
  const targetLat = sectorId && state.sectors[sectorId] ? state.sectors[sectorId].lat : 0;
  const targetLng = sectorId && state.sectors[sectorId] ? state.sectors[sectorId].lng : 0;

  if (resetAll) {
    state.sectors = {};
    state.directives = [];
  } else if (state.sectors[sectorId]) {
    delete state.sectors[sectorId];
    state.directives = state.directives.filter((d) => d.sector_id !== sectorId);
  }

  if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.forEach((rec, key) => {
      if ((resetAll && key.startsWith("sector_")) || (sectorId && key === sectorId)) {
        rec.is_active = false;
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__!.set(key, rec);
      }
    });
  }

  try {
    await supabase.from("sos_alerts").insert([
      {
        device_id: "ADMIN_SIREN_DISPATCH",
        lat: targetLat,
        lng: targetLng,
        sos_type: "CIVIL_DEFENSE_SIREN",
        status: "HALTED_SIREN",
        battery_level: 100,
        notes: JSON.stringify({
          zone_id: resetAll ? "all_landslide_sectors" : sectorId,
          action: resetAll ? "RESET_ALL_LANDSLIDE" : "HALT",
          halted_at: nowIso,
        }),
      },
    ]);

    if (resetAll) {
      await supabase
        .from("sos_alerts")
        .update({ status: "RESOLVED_SAFE" })
        .eq("sos_type", "LANDSLIDE");
    }
  } catch {}

  proxyToBackend("/api/landslide/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      sector_id: sectorId || "ALL",
      message: resetAll
        ? "All landslide sectors reset to monitoring."
        : `Landslide alert cancelled for sector ${sectorId}.`,
    },
    { headers: corsHeaders }
  );
}
