import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { isGenuineDevice } from "@/lib/deviceFilter";
import { isValidGps } from "@/lib/sentinelState";
import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";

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
  try {
    const body = await req.json();
    const device_uuid = String(body.device_uuid || "").trim();
    const rawStatus = String(body.status || "SAFE").toUpperCase();
    const status = rawStatus === "DANGER" ? "SOS" : rawStatus === "SAFE" ? "SAFE" : "UNKNOWN";

    if (!device_uuid || !/^[\w.-]{3,100}$/.test(device_uuid) || !isGenuineDevice(device_uuid)) {
      return NextResponse.json({ ok: false, error: "invalid_device" }, { status: 400, headers: corsHeaders });
    }
    if (status === "UNKNOWN") {
      return NextResponse.json({ ok: false, error: "invalid_status" }, { status: 400, headers: corsHeaders });
    }

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const hasGps = Number.isFinite(lat) && Number.isFinite(lng) && isValidGps(lat, lng);
    const nowIso = new Date().toISOString();

    const { error } = await supabase.from("sos_alerts").insert([
      {
        device_id: device_uuid,
        lat: hasGps ? lat : 0,
        lng: hasGps ? lng : 0,
        status: status === "SAFE" ? "SAFE" : "SOS",
        sos_type: status === "SAFE" ? "SAFE_CHECKIN" : "DANGER_CHECKIN",
        battery_level: Number.isFinite(body.battery_pct) ? Number(body.battery_pct) : null,
        notes: typeof body.name === "string" ? body.name.slice(0, 80) : "Safety check-in",
        created_at: nowIso,
      },
    ]);

    if (error) {
      return NextResponse.json({ ok: false, persisted: false }, { status: 503, headers: corsHeaders });
    }

    // Clear active sub-second SOS live track immediately when citizen marks safe!
    if (status === "SAFE" && isFirestoreConfigured()) {
      try {
        const loaded = await loadFirestoreStateDoc<{ devices?: Record<string, any> }>("live_tracks", true);
        if (!loaded.error && loaded.data?.devices && loaded.data.devices[device_uuid]) {
          const devices = { ...loaded.data.devices };
          delete devices[device_uuid];
          await saveFirestoreStateDoc("live_tracks", { devices }, loaded.version);
        }
      } catch {}
    }

    return NextResponse.json(
      { ok: true, persisted: true, device_uuid, status, updated_at: nowIso },
      { headers: corsHeaders }
    );
  } catch {
    return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400, headers: corsHeaders });
  }
}
