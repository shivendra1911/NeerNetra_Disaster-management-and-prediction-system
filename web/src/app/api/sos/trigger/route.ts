import { createHash } from "node:crypto";
import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";
import { isGenuineDevice } from "@/lib/deviceFilter";
import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { CitizenLocation, SOSEvent } from "@/lib/types";
import { checkRateLimit } from "@/lib/security";
import { isValidGps } from "@/lib/sentinelState";

// Global in-memory cache for fast local retrieval and mobile synchronization
declare global {
  var __NEERNETRA_SOS_EVENTS__: SOSEvent[] | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

if (!global.__NEERNETRA_SOS_EVENTS__) {
  global.__NEERNETRA_SOS_EVENTS__ = [];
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

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "anonymous";
  const rateLimit = checkRateLimit(`sos_${clientIp}`, 40, 60000);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many SOS requests. Please wait.", retry_after_sec: rateLimit.retryAfterSec },
      { status: 429, headers: corsHeaders }
    );
  }

  try {
    const body = await req.json();

    const {
      device_uuid,
      name,
      phone = "",
      lat,
      lng,
      status = "SOS",
      sos_type = "ANDROID MOBILE DISASTER BEACON",
      is_mesh_relayed = false,
      battery_pct,
      accuracy_radius_m,
      medical_distress,
      zone_id,
    } = body;

    if (typeof device_uuid !== "string" || !/^[\w.-]{3,100}$/.test(device_uuid) ||
        !isGenuineDevice(device_uuid) || body.simulated || !["SOS","SAFE","HELPING"].includes(status) ||
        typeof sos_type !== "string" || sos_type.length>400 || /^(DTN_|CIVIL_DEFENSE|ADMIN_|COLLAPSE_DISPATCH|HALTED_SIREN)/i.test(sos_type) ||
        typeof lat !== "number" || typeof lng !== "number" || !isValidGps(lat, lng)) {
      return NextResponse.json(
        { error: "Valid device, report type, status and GPS are required." },
        { status: 400, headers: corsHeaders }
      );
    }

    const measured = body.timestamp === undefined ? Date.now() : Date.parse(body.timestamp);
    if (!Number.isFinite(measured) || measured > Date.now()+600000 || measured <= Date.now()-86400000) {
      return NextResponse.json({error:"Outside 24-hour report window"},{status:422,headers:corsHeaders});
    }
    const captured = new Date(measured).toISOString();
    const eventId = "sos_" + createHash("sha256").update(JSON.stringify([device_uuid,captured,status,sos_type,lat,lng])).digest("hex");
    const battery = Number.isFinite(battery_pct) && battery_pct>=0 && battery_pct<=100 ? battery_pct : null;
    const notes = typeof body.notes === "string" ? body.notes.slice(0,500) : name ? (phone ? name+" | "+phone : String(name)) : null;
    const eventRecord: SOSEvent = {
      id: eventId,
      device_uuid,
      lat: Number(lat),
      lng: Number(lng),
      status: status as any,
      sos_type,
      is_mesh_relayed: Boolean(is_mesh_relayed),
      created_at: captured,
    };

    // Local overlays are visible only after durable storage succeeds.
    try {
      const {error}=await supabase.from("sos_alerts").insert([{
        ...(isFirestoreConfigured() ? {__receiptId:eventId} : {}),
        device_id:device_uuid,lat,lng,status,sos_type,
        battery_level:battery,notes,created_at:captured
      }]);
      if(error)throw new Error("Store unavailable");
    }catch{
      return NextResponse.json({success:false,persisted:false},{status:503,headers:corsHeaders});
    }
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
    global.__NEERNETRA_SOS_EVENTS__=global.__NEERNETRA_SOS_EVENTS__!.filter(e=>e.id!==eventId);
    global.__NEERNETRA_SOS_EVENTS__!.unshift(eventRecord);
    global.__NEERNETRA_SOS_EVENTS__!.sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
    if (global.__NEERNETRA_SOS_EVENTS__!.length > 150) {
      global.__NEERNETRA_SOS_EVENTS__!.pop();
    }

    // 2. Synchronize directly into Citizen Distress Telemetry Matrix
    const citizenRecord: CitizenLocation = {
      id: `cit-${device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
      device_uuid,
      name: name || `Citizen [${device_uuid.slice(0, 8)}]`,
      phone: phone ? String(phone).trim() : "",
      lat: Number(lat),
      lng: Number(lng),
      captured_at_iso: captured,
      is_live: Date.now()-measured<180000,
      last_seen_minutes_ago: Math.max(0,Math.floor((Date.now()-measured)/60000)),
      accuracy_radius_m: Number.isFinite(accuracy_radius_m) && accuracy_radius_m>0 ? accuracy_radius_m : undefined,
      drift_radius_m: 0,
      battery_pct: battery ?? undefined,
      status,
      sos_type,
      mesh_hops: is_mesh_relayed ? Number(body.mesh_hops || 1) : 0,
      zone_id: zone_id || undefined,
      medical_distress: medical_distress as any,
      mesh_relay_chain: Array.isArray(body.relay_path) ? body.relay_path : undefined,
    };

    const existingIndex = global.__NEERNETRA_CITIZENS__!.findIndex(
      (c) => c.device_uuid === device_uuid || c.id === citizenRecord.id
    );

    if (existingIndex >= 0) {
      if((Date.parse(global.__NEERNETRA_CITIZENS__![existingIndex].captured_at_iso || "") || 0) <= measured)
      global.__NEERNETRA_CITIZENS__![existingIndex] = {
        ...global.__NEERNETRA_CITIZENS__![existingIndex],
        ...citizenRecord,
      };
    } else {
      global.__NEERNETRA_CITIZENS__!.unshift(citizenRecord);
    }

    return NextResponse.json(
      {
        success: true,
        persisted: true,
        message_id: eventId,
        status: "STORED",
        event: eventRecord,
        citizen: citizenRecord,
      },
      { status: 200, headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: "Failed to process SOS trigger" },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function GET() {
  const events = global.__NEERNETRA_SOS_EVENTS__ || [];
  return NextResponse.json({ events, total: events.length }, { headers: corsHeaders });
}