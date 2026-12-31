import { NextRequest, NextResponse } from "next/server";
import { CitizenLocation } from "@/lib/types";
import { supabase } from "@/lib/supabase";
import { proxyToBackend, isValidGps } from "@/lib/sentinelState";
import { isFirestoreConfigured, loadFirestoreStateDoc } from "@/lib/firestoreStore";

export const dynamic = "force-dynamic";

// Unified global in-memory store for citizen telemetry (0 demo data)
declare global {
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
  var __NEERNETRA_DTN_CACHE__: Map<string, any> | undefined;
}

if (!global.__NEERNETRA_CITIZENS__) {
  global.__NEERNETRA_CITIZENS__ = [];
}

const DTN_RETENTION_MINUTES = 24 * 60; // Keep DTN-cached offline victims visible for 24 hours

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

import { isGenuineDevice } from "@/lib/deviceFilter";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const zoneIdFilter = searchParams.get("zone_id");
  const statusFilter = searchParams.get("status");
  const isLiveFilter = searchParams.get("is_live");

  // Prune legacy simulated siren beacons and mock devices from in-memory cache
  // Keep DTN-cached offline victims for up to 24 hours (1440 mins), live telemetry for 30 mins
  if (global.__NEERNETRA_CITIZENS__) {
    global.__NEERNETRA_CITIZENS__ = global.__NEERNETRA_CITIZENS__.filter((c) => {
      if (!isGenuineDevice(c.device_uuid, c.name)) return false;
      if(c.captured_at_iso){
        c.last_seen_minutes_ago=Math.max(0,Math.floor((Date.now()-Date.parse(c.captured_at_iso))/60000));
        if(c.last_seen_minutes_ago>=3)c.is_live=false;
      }
      const maxMins = c.is_cached_dtn || String(c.sos_type || "").startsWith("DTN_CACHED_") ? DTN_RETENTION_MINUTES : 30;
      return (c.last_seen_minutes_ago ?? 0) < maxMins;
    });
  }

  let result = [...(global.__NEERNETRA_CITIZENS__ || [])];

  // 0a. Merge durable sub-second emergency live tracks (1-read Firestore doc, 1s cache!)
  if (isFirestoreConfigured()) {
    try {
      const liveRes = await loadFirestoreStateDoc<{ devices?: Record<string, { latest?: any; updatedAtMs?: number }> }>("live_tracks", false, 1000);
      const devices = liveRes.data?.devices || {};
      const nowMs = Date.now();
      const cutoff = nowMs - 15 * 60_000;
      for (const [uid, rec] of Object.entries(devices)) {
        const pt = rec?.latest;
        if (!pt || !rec.updatedAtMs || rec.updatedAtMs < cutoff || !isValidGps(pt.lat, pt.lng)) continue;
        if (!isGenuineDevice(uid, pt.phone_model)) continue;
        const minsAgo = Math.max(0, Math.round((nowMs - rec.updatedAtMs) / 60000));
        const liveCit: CitizenLocation = {
          id: `cit-${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
          device_uuid: uid,
          name: pt.phone_model || `Citizen [${uid.slice(-4)}]`,
          phone: "",
          lat: Number(pt.lat),
          lng: Number(pt.lng),
          is_live: nowMs - rec.updatedAtMs < 30_000,
          last_seen_minutes_ago: minsAgo,
          accuracy_radius_m: pt.accuracy ?? undefined,
          drift_radius_m: 0,
          status: "SOS",
          sos_type: pt.sos_type || "SOS_LIVE_TRACK",
          mesh_hops: 0,
          medical_distress: "NONE",
          captured_at_iso: pt.timestamp || new Date(rec.updatedAtMs).toISOString(),
        };
        const idx = result.findIndex((c) => c.device_uuid.toLowerCase() === uid.toLowerCase());
        if (idx >= 0) {
          result[idx] = { ...result[idx], ...liveCit, battery_pct: result[idx].battery_pct };
        } else {
          result.unshift(liveCit);
        }
      }
    } catch {}
  }

  // 0. Always merge persisted DTN Cache (1-read Firestore state doc!) with refreshed ages
  if (isFirestoreConfigured()) {
    try {
      const dtnState = await loadFirestoreStateDoc<{ entries?: any[]; clear_epoch_ms?: number }>("dtn_cache");
      const clearEpoch = Number(dtnState.data?.clear_epoch_ms) || 0;
      if (!global.__NEERNETRA_DTN_CACHE__) global.__NEERNETRA_DTN_CACHE__ = new Map<string, any>();
      if (dtnState.data && Array.isArray(dtnState.data.entries)) {
        for (const [k, v] of Array.from(global.__NEERNETRA_DTN_CACHE__.entries())) {
          if (!v || v.captured_at_ms <= clearEpoch) global.__NEERNETRA_DTN_CACHE__.delete(k);
        }
        for (const rec of dtnState.data.entries) {
          if (rec?.device_uuid && rec.captured_at_ms > clearEpoch && isValidGps(rec.lat, rec.lng)) {
            global.__NEERNETRA_DTN_CACHE__.set(rec.device_uuid, rec);
          }
        }
      }
    } catch {}
  }

  if (global.__NEERNETRA_DTN_CACHE__) {
    const nowMs = Date.now();
    for (const rec of Array.from(global.__NEERNETRA_DTN_CACHE__.values())) {
      if (!rec || !isGenuineDevice(rec.device_uuid, rec.name)) continue;
      const minsAgo = Math.max(0, Math.round((nowMs - rec.captured_at_ms) / 60000));
      if (minsAgo >= DTN_RETENTION_MINUTES) continue;
      const existingIdx = result.findIndex((c) => c.device_uuid.toLowerCase() === rec.device_uuid.toLowerCase());
        if (!isValidGps(rec.lat, rec.lng)) continue;
      const dtnCit: CitizenLocation = {
        id: `cit-${rec.device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
        device_uuid: rec.device_uuid,
        name: rec.name,
        phone: "",
        lat: rec.lat,
        lng: rec.lng,
        is_live: minsAgo < 3,
        last_seen_minutes_ago: minsAgo,
        accuracy_radius_m: rec.accuracy_radius_m,
        drift_radius_m: rec.is_stale_gps ? Math.max(30, rec.accuracy_radius_m) : 0,
        battery_pct: rec.battery_pct,
        status: rec.status,
        sos_type: rec.status === "SOS" ? `DTN_CACHED_SOS (${rec.sos_type})` : "DTN_CACHED_LOCATION",
        mesh_hops: rec.mesh_hops,
        mesh_relay_chain: [...(rec.relay_path || []), `GW:${String(rec.relayed_via_gateway || "").slice(-4)}`],
        medical_distress: "NONE",
        is_cached_dtn: true,
        relayed_via_gateway: rec.relayed_via_gateway,
        relayed_by_gateways: rec.relayed_by_gateways,
        relay_path: rec.relay_path,
        captured_at_iso: rec.captured_at_iso || new Date(rec.captured_at_ms).toISOString(),
        synced_at_iso: rec.synced_at_iso,
        seq: rec.seq,
        is_stale_gps: rec.is_stale_gps,
      };
      if (existingIdx >= 0) {
        if ((Date.parse(result[existingIdx].captured_at_iso || "") || 0) <= rec.captured_at_ms) result[existingIdx] = dtnCit;
      } else {
        result.push(dtnCit);
      }
    }
  }

  // 1. Retrieve any connected devices from FastAPI backend (/api/location/live)
  try {
    const backendData = await proxyToBackend<any>("/api/location/live");
    if (backendData && Array.isArray(backendData.devices)) {
      for (const dev of backendData.devices) {
        if (!dev.device_uuid || !isGenuineDevice(dev.device_uuid, dev.name)) continue;
        const elapsedSecs = Number(dev.elapsed_seconds_since_sync) || 0;
        const lastSeenMins = Math.max(0, Math.round(elapsedSecs / 60));
        if (lastSeenMins > 30) continue;
        const existingIdx = result.findIndex((c) => c.device_uuid === dev.device_uuid);
        const isLive = !dev.isUnresponsiveDanger && lastSeenMins < 30;
        if (!isValidGps(dev.lat, dev.lng)) continue;
        const citObj: CitizenLocation = {
          id: `cit-${dev.device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
          device_uuid: dev.device_uuid,
          name: dev.name || `Citizen [${dev.device_uuid.slice(0, 8)}]`,
          phone: dev.phone || "",
          lat: Number(dev.lat),
          lng: Number(dev.lng),
          is_live: isLive,
          last_seen_minutes_ago: lastSeenMins,
          captured_at_iso:new Date(Date.now()-elapsedSecs*1000).toISOString(),
          accuracy_radius_m: Number(dev.accuracy) || undefined,
          drift_radius_m: 0,
          battery_pct: dev.battery_level ?? undefined,
          status: dev.status === "SOS" ? "SOS" : "SAFE",
          sos_type: dev.status === "SOS" ? "MOBILE DISTRESS" : "LOCATION_TRACKING",
          mesh_hops: Number(dev.mesh_hops) || 0,
          zone_id: dev.zone_id || undefined,
          medical_distress: "NONE",
        };
        if (existingIdx >= 0) {
          if((Date.parse(result[existingIdx].captured_at_iso || "") || 0) < Date.parse(citObj.captured_at_iso!)) result[existingIdx] = citObj;
        } else {
          result.push(citObj);
        }
      }
    }
  } catch {}

  // 2. Retrieve any cloud-synced alerts from Supabase (with fast failover if offline)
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
      const clearRow = cloudAlerts.find((a: any) => a.sos_type === "DTN_CACHE_CLEAR");
      const dtnClearedAtMs = clearRow?.created_at ? Date.parse(clearRow.created_at) || 0 : 0;

      for (const alert of cloudAlerts) {
        if (alert.sos_type === "DTN_CACHE_CLEAR" || alert.sos_type === "CIVIL_DEFENSE_SIREN" || alert.sos_type === "COLLAPSE_DISPATCH" || alert.sos_type === "HALTED_SIREN") {
          continue;
        }
        if (alert.status === "RESOLVED_SAFE" || alert.status === "CLEARED") {
          continue;
        }
        if (!isGenuineDevice(alert.device_id, alert.notes)) {
          continue;
        }
        if (!isValidGps(alert.lat, alert.lng)) {
          continue;
        }

        const alertMs = Date.parse(alert.created_at) || 0;
        const lastSeenMins = Math.max(0, Math.round((Date.now() - alertMs) / 60000));
        const isDtnRow = String(alert.sos_type || "").startsWith("DTN_CACHED_");
        if (isDtnRow && dtnClearedAtMs > 0 && alertMs <= dtnClearedAtMs) {
          continue;
        }
        // Retain DTN-cached offline victims up to 24h; live telemetry up to 30m
        if (lastSeenMins > (isDtnRow ? DTN_RETENTION_MINUTES : 30)) {
          continue;
        }

        const devId = alert.device_id || `mobile-${alert.id ? String(alert.id).slice(0, 6) : "node"}`;
        const existingIdx = result.findIndex((c) => c.device_uuid === devId);

        let parsedMedical = "NONE";
        if (alert.sos_type === "HIGH_WATER_EVACUATION" || alert.notes?.includes("WATER_RISING")) {
          parsedMedical = "WATER_RISING";
        } else if (alert.notes?.includes("CRITICAL_INJURY")) {
          parsedMedical = "CRITICAL_INJURY";
        } else if (alert.notes?.includes("ELDERLY_IMMOBILE")) {
          parsedMedical = "ELDERLY_IMMOBILE";
        } else if (alert.notes?.includes("HYPOTHERMIA")) {
          parsedMedical = "HYPOTHERMIA";
        }

        let parsedName = `Citizen [${devId.replace(/^dev_/, "").slice(0, 6)}]`;
        let parsedPhone = "";

        if (alert.notes) {
          const trimmedNotes = String(alert.notes).trim();
          if (trimmedNotes.startsWith("{")) {
            try {
              const obj = JSON.parse(trimmedNotes);
              if (obj?.phone_model) parsedName = String(obj.phone_model);
              else if (obj?.sector_name) parsedName = String(obj.sector_name);
              if (obj?.phone) parsedPhone = String(obj.phone);
            } catch {}
          } else {
            const parts = trimmedNotes.split("|").map((p: string) => p.trim());
            if (parts.length > 0 && parts[0].length > 0) {
              const rawCandidate = parts[0];
              if (
                !rawCandidate.includes("Periodic live") &&
                !rawCandidate.includes("Confirmed SAFE") &&
                !rawCandidate.includes("Immediate assistance")
              ) {
                parsedName = rawCandidate;
              }
            }
            if (parts.length > 1 && parts[1].length > 0) {
              if (parts[1].startsWith("+") || /^\d{7,}$/.test(parts[1])) {
                parsedPhone = parts[1];
              }
            }
          }
        }

        let parsedSosType = alert.sos_type || "LOCATION_TRACKING";
        if (
          alert.notes?.includes("TOUCH_FREE_MOTION_SAFE") ||
          alert.notes?.includes("Gyro/Motion Sensor")
        ) {
          parsedSosType = "TOUCH_FREE_MOTION_SAFE";
        } else if (parsedSosType === "CHECKIN") {
          parsedSosType = "LOCATION_TRACKING";
        }

        const isExplicitSos =
          alert.status === "SOS" ||
          alert.sos_type === "HIGH_WATER_EVACUATION" ||
          alert.sos_type === "TRAPPED" ||
          alert.sos_type === "LANDSLIDE" ||
          alert.sos_type === "COLLAPSE" ||
          alert.sos_type === "DTN_CACHED_SOS" ||
          parsedMedical !== "NONE";

        const isLiveInDisasterMode = lastSeenMins < 30;

        const parsedCitizen: CitizenLocation = {
          id: `cit-${devId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
          device_uuid: devId,
          name: parsedName,
          phone: parsedPhone,
          lat: Number(alert.lat),
          lng: Number(alert.lng),
          is_live: isLiveInDisasterMode,
          last_seen_minutes_ago: lastSeenMins,
          captured_at_iso:alert.created_at,
          accuracy_radius_m: Number(alert.accuracy_radius_m) || undefined,
          drift_radius_m: 0,
          battery_pct: alert.battery_level ?? undefined,
          status: isExplicitSos ? "SOS" : alert.status === "HELPING" ? "HELPING" : "SAFE",
          sos_type: parsedSosType,
          mesh_hops: Number(alert.mesh_hops || alert.hops) || 0,
          medical_distress: parsedMedical as any,
          ...(isDtnRow ? { is_cached_dtn: true } : {}),
        };

        if (existingIdx >= 0) {
          const existing = result[existingIdx];
          const previous=Date.parse(existing.captured_at_iso || "");
          if(Number.isFinite(previous) ? previous<alertMs : (existing.last_seen_minutes_ago??Infinity)>lastSeenMins)
            result[existingIdx]=parsedCitizen;
        } else {
          result.push(parsedCitizen);
        }
      }
    }
  } catch (err) {
    // Cloud sync fallback gracefully to in-memory
  }

  // Enforce only genuine devices: 30m window for live pings, 24h retention for DTN-cached offline victims
  result = result.filter((c) => {
    if (!isGenuineDevice(c.device_uuid, c.name)) return false;
    const maxMins = c.is_cached_dtn || String(c.sos_type || "").startsWith("DTN_CACHED_") ? DTN_RETENTION_MINUTES : 30;
    return (c.last_seen_minutes_ago ?? 0) < maxMins;
  });

  // Deduplicate multiple telemetry streams by device_uuid
  const uniqueCitizens: CitizenLocation[] = [];
  const seenIdentities = new Set<string>();
  for (const c of result) {
    const identityKey = (c.device_uuid || "").toLowerCase();
    if (!seenIdentities.has(identityKey)) {
      seenIdentities.add(identityKey);
      uniqueCitizens.push(c);
    }
  }
  result = uniqueCitizens;

  // Synchronize unified global store for cross-route radar and connected device counters
  global.__NEERNETRA_CITIZENS__ = result;

  if (zoneIdFilter) {
    result = result.filter((c) => !c.zone_id || c.zone_id === zoneIdFilter);
  }
  if (statusFilter) {
    result = result.filter((c) => c.status === statusFilter);
  }
  if (isLiveFilter !== null) {
    const isLive = isLiveFilter === "true";
    result = result.filter((c) => c.is_live === isLive);
  }

  const offlineMeshCount = result.filter((c) => c.is_cached_dtn || !c.is_live).length;
  const liveCount = result.length - offlineMeshCount;
  const lastKnownCount = offlineMeshCount;

  return NextResponse.json(
    {
      status: "success",
      total: result.length,
      live_count: liveCount,
      last_known_count: lastKnownCount,
      citizens: result,
      last_synced: new Date().toISOString(),
    },
    { headers: corsHeaders }
  );
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const device_uuid = String(body.device_uuid || "").trim();
    if (!device_uuid) {
      return NextResponse.json(
        { error: "device_uuid is required." },
        { status: 400, headers: corsHeaders }
      );
    }
    if (!isGenuineDevice(device_uuid, body.name)) {
      return NextResponse.json({ status: "ignored_mock_device" }, { headers: corsHeaders });
    }
    if (!isValidGps(body.lat, body.lng)) {
      return NextResponse.json(
        { error: "Valid GPS coordinates (lat, lng) are required." },
        { status: 400, headers: corsHeaders }
      );
    }
    const newCitizen: CitizenLocation = {
      id: body.id || `cit-${device_uuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
      device_uuid,
      name: body.name || `Citizen [${device_uuid.slice(0, 8)}]`,
      phone: body.phone || "",
      lat: Number(body.lat),
      lng: Number(body.lng),
      is_live: body.is_live !== undefined ? Boolean(body.is_live) : true,
      last_seen_minutes_ago: Number(body.last_seen_minutes_ago) || 0,
      captured_at_iso:new Date().toISOString(),
      accuracy_radius_m: Number(body.accuracy_radius_m) || undefined,
      drift_radius_m: Number(body.drift_radius_m) || (body.is_live ? 0 : 300),
      battery_pct: body.battery_pct ?? undefined,
      status: body.status || "SOS",
      sos_type: body.sos_type || "MOBILE DISTRESS BEACON",
      mesh_hops: Number(body.mesh_hops) || 0,
      zone_id: body.zone_id || undefined,
      medical_distress: body.medical_distress || "WATER_RISING",
    };

    if (!global.__NEERNETRA_CITIZENS__) {
      global.__NEERNETRA_CITIZENS__ = [];
    }

    const existingIndex = global.__NEERNETRA_CITIZENS__.findIndex(
      (c) => c.device_uuid === device_uuid || c.id === newCitizen.id
    );

    if (existingIndex >= 0) {
      global.__NEERNETRA_CITIZENS__[existingIndex] = {
        ...global.__NEERNETRA_CITIZENS__[existingIndex],
        ...newCitizen,
      };
    } else {
      global.__NEERNETRA_CITIZENS__.unshift(newCitizen);
    }

    return NextResponse.json(
      { success: true, citizen: newCitizen },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: "Failed to record citizen location", details: err.message },
      { status: 400, headers: corsHeaders }
    );
  }
}
