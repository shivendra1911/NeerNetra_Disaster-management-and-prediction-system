import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { CitizenLocation } from "@/lib/types";
import { isGenuineDevice } from "@/lib/deviceFilter";
import { validateAdminAuth } from "@/lib/security";
import { isValidGps } from "@/lib/sentinelState";
import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";

export const dynamic = "force-dynamic";

const LIVE_TRACKS_DOC = "live_tracks";
const LIVE_TRACK_TTL_MS = 15 * 60_000;
const MAX_LIVE_DEVICES = 40;
const MAX_POINTS_PER_DEVICE = 20;

interface LiveTrackDoc {
  devices: Record<
    string,
    {
      latest: TelemetryBreadcrumb;
      updatedAtMs: number;
      points: TelemetryBreadcrumb[];
    }
  >;
}

export interface TelemetryBreadcrumb {
  id: string;
  device_uuid: string;
  phone_model?: string;
  lat: number;
  lng: number;
  altitude?: number | null;
  accuracy?: number | null;
  speed?: number | null;
  status: string;
  sos_type?: string;
  timestamp: string;
}

declare global {
  var __NEERNETRA_TELEMETRY_STREAM__: TelemetryBreadcrumb[] | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

if (!global.__NEERNETRA_TELEMETRY_STREAM__) {
  global.__NEERNETRA_TELEMETRY_STREAM__ = [];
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

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const deviceId = searchParams.get("device_uuid");

  let stream = [...(global.__NEERNETRA_TELEMETRY_STREAM__ || [])];

  if (deviceId) {
    stream = stream.filter((b) => b.device_uuid === deviceId);
  }

  // Merge durable sub-second emergency tracks (1 Firestore read, 1s cache — works across all Vercel instances!)
  if (isFirestoreConfigured()) {
    try {
      const liveRes = await loadFirestoreStateDoc<LiveTrackDoc>(LIVE_TRACKS_DOC, false, 1000);
      const devices = liveRes.data?.devices || {};
      const cutoff = Date.now() - LIVE_TRACK_TTL_MS;
      for (const [uid, rec] of Object.entries(devices)) {
        if (!rec || rec.updatedAtMs < cutoff) continue;
        if (deviceId && uid !== deviceId) continue;
        for (const pt of rec.points || []) {
          if (pt && pt.device_uuid && isValidGps(pt.lat, pt.lng) && isGenuineDevice(pt.device_uuid, pt.phone_model)) {
            if (!stream.some((s) => s.id === pt.id || (s.device_uuid === pt.device_uuid && s.timestamp === pt.timestamp))) {
              stream.push(pt);
            }
          }
        }
      }
    } catch {}
  }

  // Also pull latest breadcrumbs from Supabase sos_alerts (with fast timeout)
  try {
    const supabasePromise = supabase
      .from("sos_alerts")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(40);
    const timeoutPromise = new Promise<{ data: null }>((resolve) =>
      setTimeout(() => resolve({ data: null }), 3500)
    );
    const { data: cloudAlerts } = (await Promise.race([
      supabasePromise,
      timeoutPromise,
    ])) as any;

    if (cloudAlerts && Array.isArray(cloudAlerts)) {
      for (const alert of cloudAlerts) {
        if (
          !alert.device_id ||
          !isGenuineDevice(alert.device_id, alert.notes)
        ) {
          continue;
        }

        const isTelemetry =
          alert.notes?.includes("5s Stream") ||
          alert.notes?.includes("live GPS") ||
          alert.notes?.includes("Periodic") ||
          alert.notes?.includes("check-in") ||
          alert.status === "SOS_STREAM" ||
          alert.status === "LOCATION_TRACKING" ||
          alert.status === "SOS" ||
          alert.sos_type === "LOCATION_TRACKING" ||
          alert.sos_type === "CHECKIN";

        if (isTelemetry && isValidGps(alert.lat, alert.lng)) {
          const exists = stream.some(
            (s) =>
              s.id === alert.id ||
              (s.device_uuid === alert.device_id && s.timestamp === alert.created_at)
          );
          if (!exists) {
            let model = "";
            let parsedAcc: number | null = null;
            let parsedAlt: number | null = null;
            if (alert.notes) {
              const parts = String(alert.notes).split("|");
              const candidate = parts[0] ? parts[0].trim() : "";
              const isActionNote =
                !candidate ||
                candidate.startsWith("{") ||
                /Confirmed SAFE|Immediate assistance|Periodic live|Safety check-in|TOUCH_FREE_MOTION_SAFE|Gyro\/Motion/i.test(candidate);
              if (!isActionNote) model = candidate;
              const accMatch = String(alert.notes).match(/Acc:\s*±?(\d+(?:\.\d+)?)m/i);
              if (accMatch) parsedAcc = Number(accMatch[1]);
              const altMatch = String(alert.notes).match(/Alt:\s*(-?\d+(?:\.\d+)?)m/i);
              if (altMatch) parsedAlt = Number(altMatch[1]);
            }
            stream.push({
              id: alert.id || `cloud-${alert.device_id}-${alert.created_at}`,
              device_uuid: alert.device_id,
              phone_model: model || `Node [${String(alert.device_id).slice(-4)}]`,
              lat: Number(alert.lat),
              lng: Number(alert.lng),
              altitude: parsedAlt,
              accuracy: parsedAcc,
              speed: null,
              status: alert.status || "SOS_STREAM",
              sos_type: alert.sos_type || "LOCATION_TRACKING",
              timestamp: alert.created_at || new Date().toISOString(),
            });
          }
        }
      }
    }
  } catch (err) {
    console.debug("[TelemetryStream API] Supabase query notice:", err);
  }

  // Filter out any lingering dummy entries from memory stream as well
  stream = stream.filter((b) => {
    if (!b.device_uuid) return false;
    return isGenuineDevice(b.device_uuid, b.phone_model);
  });

  // Sort descending by timestamp
  stream.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  // Cap at 100 entries
  const capped = stream.slice(0, 100);

  // Check admin authorization: if unauthenticated, omit sensitive personal telemetry fields like phone_model
  const isAdmin = validateAdminAuth(req).authorized;
  const sanitizeBreadcrumb = (b: TelemetryBreadcrumb): TelemetryBreadcrumb => {
    if (isAdmin) {
      return b;
    }
    return {
      id: b.id,
      device_uuid: b.device_uuid,
      lat: b.lat,
      lng: b.lng,
      altitude: b.altitude,
      accuracy: b.accuracy,
      speed: b.speed,
      status: b.status,
      sos_type: b.sos_type,
      timestamp: b.timestamp,
    };
  };

  const sanitizedCapped = capped.map(sanitizeBreadcrumb);

  // Group latest by device
  const deviceMap: Record<string, TelemetryBreadcrumb> = {};
  for (const b of sanitizedCapped) {
    if (!deviceMap[b.device_uuid]) {
      deviceMap[b.device_uuid] = b;
    }
  }

  return NextResponse.json(
    {
      success: true,
      count: sanitizedCapped.length,
      active_devices_count: Object.keys(deviceMap).length,
      latest_per_device: Object.values(deviceMap),
      breadcrumbs: sanitizedCapped,
    },
    { headers: corsHeaders }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      device_uuid,
      lat,
      lng,
      altitude = null,
      accuracy = null,
      speed = null,
      phone_model,
      status = "SOS_STREAM",
      sos_type = "LOCATION_TRACKING",
      timestamp = new Date().toISOString(),
    } = body;

    if (!device_uuid || !isValidGps(lat, lng)) {
      return NextResponse.json({ error: "Missing device_uuid or valid GPS coordinates" }, { status: 400, headers: corsHeaders });
    }

    const resolvedModel = String(phone_model || "").trim() || `Node [${String(device_uuid).slice(-4)}]`;

    if (!isGenuineDevice(device_uuid, resolvedModel)) {
      return NextResponse.json({ status: "ignored_mock_device" }, { headers: corsHeaders });
    }

    const breadcrumb: TelemetryBreadcrumb = {
      id: `pt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      device_uuid,
      phone_model: resolvedModel,
      lat: Number(lat),
      lng: Number(lng),
      altitude: altitude !== null && Number.isFinite(Number(altitude)) ? Number(altitude) : null,
      accuracy: accuracy !== null && Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
      speed: speed !== null && Number.isFinite(Number(speed)) ? Number(speed) : null,
      status,
      sos_type,
      timestamp,
    };

    if (!global.__NEERNETRA_TELEMETRY_STREAM__) {
      global.__NEERNETRA_TELEMETRY_STREAM__ = [];
    }

    // Prepend to in-memory store
    global.__NEERNETRA_TELEMETRY_STREAM__.unshift(breadcrumb);

    // Keep memory clean (max 500 points)
    if (global.__NEERNETRA_TELEMETRY_STREAM__.length > 500) {
      global.__NEERNETRA_TELEMETRY_STREAM__.pop();
    }

    // Mirror to active citizens radar store so dashboard connectedMobileCount updates immediately
    const citizen: CitizenLocation = {
      id: `cit-${device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
      device_uuid,
      name: resolvedModel,
      phone: body.phone || "",
      lat: Number(lat),
      lng: Number(lng),
      is_live: true,
      last_seen_minutes_ago: 0,
      captured_at_iso:new Date().toISOString(),
      accuracy_radius_m: breadcrumb.accuracy ?? undefined,
      drift_radius_m: 0,
      battery_pct: Number.isFinite(body.battery_pct) ? body.battery_pct : undefined,
      status: status === "SOS" ? "SOS" : "SAFE",
      sos_type: sos_type || "HIGH FREQUENCY TELEMETRY",
      mesh_hops: 0,
      zone_id: body.zone_id || undefined,
      medical_distress: "NONE",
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

    const isEmergency = status === "SOS" || status === "SOS_STREAM";

    // Persist active emergency tracks to single Firestore doc `neernetra_state/live_tracks`
    // (1 doc overwrite at up to 500ms cadence per active SOS device; keeps `sos_alerts` unflooded!)
    if (isEmergency && isFirestoreConfigured()) {
      try {
        const lastLiveMap: Map<string, number> =
          (global as any).__NEERNETRA_LAST_LIVE_TRACK_WRITE__ ||
          ((global as any).__NEERNETRA_LAST_LIVE_TRACK_WRITE__ = new Map<string, number>());
        const nowMs = Date.now();
        const prevMs = lastLiveMap.get(device_uuid) || 0;
        if (nowMs - prevMs >= 450) {
          lastLiveMap.set(device_uuid, nowMs);
          for (let attempt = 0; attempt < 2; attempt++) {
            const loaded = await loadFirestoreStateDoc<LiveTrackDoc>(LIVE_TRACKS_DOC, true);
            if (loaded.error) break;
            const devices = { ...(loaded.data?.devices || {}) };
            const cutoff = nowMs - LIVE_TRACK_TTL_MS;
            for (const [k, v] of Object.entries(devices)) {
              if (!v || v.updatedAtMs < cutoff) delete devices[k];
            }
            const cur = devices[device_uuid];
            const pts = [breadcrumb, ...(cur?.points || []).filter((p) => p.timestamp !== breadcrumb.timestamp)].slice(0, MAX_POINTS_PER_DEVICE);
            devices[device_uuid] = { latest: breadcrumb, updatedAtMs: nowMs, points: pts };
            const keys = Object.keys(devices);
            if (keys.length > MAX_LIVE_DEVICES) {
              keys.sort((a, b) => devices[a].updatedAtMs - devices[b].updatedAtMs);
              for (const k of keys.slice(0, keys.length - MAX_LIVE_DEVICES)) delete devices[k];
            }
            const saved = await saveFirestoreStateDoc(LIVE_TRACKS_DOC, { devices }, loaded.version);
            if (saved.ok) break;
            if (!String(saved.error || "").includes("409") && !String(saved.error || "").includes("412")) break;
          }
        }
      } catch (ltErr) {
        console.debug("[TelemetryStream API] live_tracks persistence notice:", ltErr);
      }
    }

    // Also persist periodic point to `sos_alerts` (max 1/60s for non-SOS or SOS_STREAM so sos_alerts stays clean)
    try {
      const lastMap: Map<string, number> =
        (global as any).__NEERNETRA_LAST_TELEMETRY_CLOUD_WRITE__ ||
        ((global as any).__NEERNETRA_LAST_TELEMETRY_CLOUD_WRITE__ = new Map<string, number>());
      const nowMs = Date.now();
      const prevMs = lastMap.get(device_uuid) || 0;
      if (status === "SOS" || nowMs - prevMs >= 60_000) {
        lastMap.set(device_uuid, nowMs);
        const accLabel = breadcrumb.accuracy != null ? `Acc: ±${Math.round(breadcrumb.accuracy)}m` : "Acc: n/a";
        const altLabel = breadcrumb.altitude != null ? `Alt: ${Math.round(breadcrumb.altitude)}m` : "Alt: n/a";
        await supabase.from("sos_alerts").insert({
          device_id: device_uuid,
          lat: Number(lat),
          lng: Number(lng),
          status,
          sos_type,
          notes: `${resolvedModel} | ${isEmergency ? "Live SOS Stream" : "Periodic"} | ${accLabel} | ${altLabel}`,
        });
      }
    } catch (dbErr) {
      console.debug("[TelemetryStream API] Cloud persistence notice:", dbErr);
    }

    return NextResponse.json(
      { success: true, durable_emergency: isEmergency && isFirestoreConfigured(), breadcrumb, active_citizens: global.__NEERNETRA_CITIZENS__.length },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500, headers: corsHeaders });
  }
}
