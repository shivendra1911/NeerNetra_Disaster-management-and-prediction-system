import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, StormAlertState } from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { CitizenLocation } from "@/lib/types";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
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

  const deviceUuid = body.device_uuid || `dev_storm_${Math.random().toString(36).substring(2, 8)}`;
  const lat = Number(body.lat) || 28.5460;
  const lng = Number(body.lng) || 77.2734;
  const severity = body.severity || "SQUALL_WARNING";
  const pressureDeltaHpa = Number(body.pressure_delta_hpa) || 4.5;
  const currentPressureHpa = Number(body.current_pressure_hpa) || 1008.7;
  const baselinePressureHpa = Number(body.baseline_pressure_hpa) || 1013.2;
  const nowIso = new Date().toISOString();
  const notes = body.notes || `Atmospheric pressure dropped by ${pressureDeltaHpa.toFixed(1)} hPa in <=3h!`;

  const alertEntry: StormAlertState = {
    id: `storm_${Date.now()}_${deviceUuid.slice(-4)}`,
    device_uuid: deviceUuid,
    severity,
    pressure_delta_hpa: pressureDeltaHpa,
    current_pressure_hpa: currentPressureHpa,
    baseline_pressure_hpa: baselinePressureHpa,
    lat,
    lng,
    timestamp: nowIso,
    notes,
  };

  const state = getGlobalState();
  if (!state.stormAlerts) state.stormAlerts = [];
  // Retain alerts within last 30 minutes
  const nowMs = Date.now();
  state.stormAlerts = state.stormAlerts.filter(
    (a) => nowMs - new Date(a.timestamp).getTime() <= 30 * 60 * 1000
  );
  state.stormAlerts.unshift(alertEntry);

  // Mirror to active citizen radar store
  if (!global.__NEERNETRA_CITIZENS__) {
    global.__NEERNETRA_CITIZENS__ = [];
  }
  const existingCitIdx = global.__NEERNETRA_CITIZENS__.findIndex((c) => c.device_uuid === deviceUuid);
  const stormCit: CitizenLocation = {
    id: `cit-${deviceUuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    device_uuid: deviceUuid,
    name: `Citizen [${deviceUuid.slice(0, 8)}] (Storm Guard)`,
    phone: "+91 98765 43210",
    lat,
    lng,
    is_live: true,
    last_seen_minutes_ago: 0,
    accuracy_radius_m: 10,
    drift_radius_m: 0,
    battery_pct: 85,
    status: "SOS",
    sos_type: "SURGE_FLOOD",
    mesh_hops: 0,
    zone_id: "storm_sector",
    medical_distress: "WATER_RISING",
  };
  if (existingCitIdx >= 0) {
    global.__NEERNETRA_CITIZENS__[existingCitIdx] = { ...global.__NEERNETRA_CITIZENS__[existingCitIdx], ...stormCit };
  } else {
    global.__NEERNETRA_CITIZENS__.unshift(stormCit);
  }

  // Push to Supabase
  try {
    supabase.from("sos_alerts").insert([
      {
        device_id: deviceUuid,
        lat,
        lng,
        sos_type: "SURGE_FLOOD",
        status: "SOS",
        battery_level: 85,
        notes: JSON.stringify({
          severity,
          pressure_delta_hpa: pressureDeltaHpa,
          current_pressure_hpa: currentPressureHpa,
          notes,
          timestamp: nowIso,
        }),
      },
    ]).then(() => {});
  } catch {}

  return NextResponse.json(
    {
      success: true,
      alert: alertEntry,
      active_count: state.stormAlerts.length,
      message: `⛈️ Storm alert registered: -${pressureDeltaHpa.toFixed(1)} hPa pressure drop recorded at ${lat.toFixed(4)}°N, ${lng.toFixed(4)}°E`,
    },
    { headers: corsHeaders }
  );
}
