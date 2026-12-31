import { NextRequest, NextResponse } from "next/server";
import { CitizenLocation } from "@/lib/types";
import { isGenuineDevice } from "@/lib/deviceFilter";
import { isValidGps } from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";

declare global {
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

if (!global.__NEERNETRA_CITIZENS__) {
  global.__NEERNETRA_CITIZENS__ = [];
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  const citizens = (global.__NEERNETRA_CITIZENS__ || []).filter((c) =>
    isGenuineDevice(c.device_uuid, c.name)
  );
  return NextResponse.json(
    {
      status: "success",
      total: citizens.length,
      citizens,
    },
    { headers: corsHeaders }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const device_uuid = String(body.device_uuid || "").trim();
    if (!device_uuid || !isValidGps(body.lat, body.lng)) {
      return NextResponse.json(
        { error: "Valid device_uuid and GPS coordinates (lat, lng) are required." },
        { status: 400, headers: corsHeaders }
      );
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);

    let parsedName = body.name;
    if (!parsedName && body.notes) {
      const parts = body.notes.split("|");
      if (parts[0] && parts[0].trim().length > 0) {
        parsedName = parts[0].trim();
      }
    }
    if (!parsedName) {
      parsedName = `Citizen [${device_uuid.slice(0, 8)}]`;
    }

    if (!isGenuineDevice(device_uuid, parsedName)) {
      return NextResponse.json({ status: "ignored_mock_device" }, { headers: corsHeaders });
    }

    const rawBat = body.battery_pct ?? body.battery_level;
    const batteryPct = Number.isFinite(Number(rawBat)) && Number(rawBat) > 0 ? Math.min(100, Math.round(Number(rawBat))) : undefined;
    const citizen: CitizenLocation = {
      id: `cit-${device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
      device_uuid,
      name: parsedName,
      phone: body.phone || "",
      lat,
      lng,
      is_live: true,
      last_seen_minutes_ago: 0,
      accuracy_radius_m: Number(body.accuracy ?? body.accuracy_radius_m ?? 10),
      drift_radius_m: 0,
      battery_pct: batteryPct,
      status: body.status || "SAFE",
      sos_type: body.sos_type || "PERIODIC TELEMETRY BEACON",
      mesh_hops: Number(body.mesh_hops) || 0,
      zone_id: body.zone_id || undefined,
      medical_distress: body.medical_distress || "NONE",
    };

    if (!global.__NEERNETRA_CITIZENS__) {
      global.__NEERNETRA_CITIZENS__ = [];
    }

    const existingIndex = global.__NEERNETRA_CITIZENS__.findIndex(
      (c) => c.device_uuid === device_uuid
    );

    if (existingIndex >= 0) {
      const currentStatus = global.__NEERNETRA_CITIZENS__[existingIndex].status;
      global.__NEERNETRA_CITIZENS__[existingIndex] = {
        ...global.__NEERNETRA_CITIZENS__[existingIndex],
        ...citizen,
        status: currentStatus === "SOS" ? "SOS" : citizen.status,
      };
    } else {
      global.__NEERNETRA_CITIZENS__.unshift(citizen);
    }

    // Persist check-in to Supabase so active device count survives Vercel cold starts
    try {
      await supabase.from("sos_alerts").insert([
        {
          device_id: device_uuid,
          lat,
          lng,
          status: citizen.status === "SOS" ? "SOS" : "LOCATION_TRACKING",
          sos_type: "CHECKIN",
          battery_level: batteryPct,
          notes: body.notes || `${parsedName} | Periodic live GPS location check-in`,
        },
      ]);
    } catch {}

    // Mirror to FastAPI backend asynchronously to maintain active sector quorum nodes
    try {
      const { proxyToBackend } = await import("@/lib/sentinelState");
      proxyToBackend("/api/location/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_uuid,
          lat,
          lng,
          altitude: body.altitude != null ? Number(body.altitude) : undefined,
          accuracy: Number(body.accuracy ?? body.accuracy_radius_m ?? 5.0),
          battery_level: batteryPct,
          last_synced_at: body.last_synced_at || new Date().toISOString(),
          zone_id: body.zone_id || "local_sector",
        }),
      }).catch(() => {});
    } catch {}

    return NextResponse.json(
      { success: true, message: "Location synced", device_uuid, lat, lng, total_connected: global.__NEERNETRA_CITIZENS__.length },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: "Failed to sync location", details: err.message },
      { status: 400, headers: corsHeaders }
    );
  }
}
