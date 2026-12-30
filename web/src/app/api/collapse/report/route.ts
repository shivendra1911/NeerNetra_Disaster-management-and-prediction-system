import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  DeviceFallReport,
  isValidGps,
  haversineMeters,
  computeCollapseThreshold,
} from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { CitizenLocation } from "@/lib/types";
import { resolveAreaName } from "@/lib/areaResolver";
import { checkRateLimit } from "@/lib/security";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

declare global {
  var __NEERNETRA_MOBILE_SIREN_DISPATCHES__: Map<string, MobileSirenRecord> | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

const CLUSTER_RADIUS_M = 100;
const SIMULTANEOUS_WINDOW_MS = 120_000; // 2 min window to correlate simultaneous drops
const ACTIVE_SCAN_RADIUS_M = 1500;
const ACTIVE_DEVICE_WINDOW_MS = 30 * 60_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const rateLimit = checkRateLimit(`collapse_${clientIp}`, 60, 60000);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many collapse reports. Please wait.", retry_after_sec: rateLimit.retryAfterSec },
      { status: 429, headers: corsHeaders }
    );
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: corsHeaders });
  }

  if (!isValidGps(body.lat, body.lng)) {
    return NextResponse.json(
      { error: "Valid GPS coordinates (lat, lng) are required for collapse reporting." },
      { status: 400, headers: corsHeaders }
    );
  }

  const deviceUuid =
    String(body.device_uuid || "").trim() ||
    `col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  const peakG = Number.isFinite(Number(body.peak_g)) ? Number(body.peak_g) : 4.5;
  const freeFallMs = Number.isFinite(Number(body.free_fall_ms)) ? Number(body.free_fall_ms) : 350;
  const confidence = Number.isFinite(Number(body.confidence)) ? Math.min(1, Math.max(0, Number(body.confidence))) : 0.94;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const phoneModel =
    String(body.phone_model || body.device_model || "").trim() ||
    `Device [${deviceUuid.slice(-6).toUpperCase()}]`;

  const deviceReport: DeviceFallReport = {
    device_id: deviceUuid,
    phone_model: phoneModel,
    peak_g: peakG,
    free_fall_ms: freeFallMs,
    confidence,
    timestamp: nowIso,
    lat,
    lng,
    notes: body.notes || `Kinetic impact (${peakG.toFixed(1)}g, free-fall ${freeFallMs}ms)`,
  };

  // 1. Read recent Supabase COLLAPSE rows + active devices within 1.5km for cross-lambda quorum
  const clusterRows: DeviceFallReport[] = [deviceReport];
  const nearbyActiveIds = new Set<string>([deviceUuid]);
  let existingClusterId: string | null = null;
  let globalResetMs = 0;

  try {
    const activeCutoffIso = new Date(nowMs - ACTIVE_DEVICE_WINDOW_MS).toISOString();
    const [resetRes, collapseRes, activeRes] = await Promise.all([
      supabase
        .from("sos_alerts")
        .select("created_at, notes")
        .eq("sos_type", "CIVIL_DEFENSE_SIREN")
        .eq("status", "HALTED_SIREN")
        .gte("created_at", activeCutoffIso)
        .order("created_at", { ascending: false })
        .limit(10),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, status, notes, created_at")
        .eq("sos_type", "COLLAPSE")
        .neq("status", "RESOLVED_SAFE")
        .gte("created_at", activeCutoffIso)
        .order("created_at", { ascending: false })
        .limit(200),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, sos_type")
        .gte("created_at", activeCutoffIso)
        .limit(500),
    ]);

    if (Array.isArray(resetRes.data)) {
      for (const r of resetRes.data) {
        try {
          const parsed = typeof r.notes === "string" ? JSON.parse(r.notes) : r.notes;
          if (parsed?.action === "RESET_ALL" || parsed?.zone_id === "collapse_sectors") {
            const ms = Date.parse(r.created_at) || 0;
            if (ms > globalResetMs) globalResetMs = ms;
          }
        } catch {}
      }
    }

    if (Array.isArray(collapseRes.data)) {
      const seenDevices = new Set<string>([deviceUuid]);
      for (const row of collapseRes.data) {
        const rowMs = Date.parse(row.created_at) || 0;
        if (globalResetMs > 0 && rowMs <= globalResetMs) continue;
        if (nowMs - rowMs > SIMULTANEOUS_WINDOW_MS && row.status !== "CONFIRMED_COLLAPSE") continue;
        if (!isValidGps(row.lat, row.lng)) continue;
        const rLat = Number(row.lat);
        const rLng = Number(row.lng);
        if (haversineMeters(lat, lng, rLat, rLng) > CLUSTER_RADIUS_M) continue;

        let meta: any = {};
        try {
          if (row.notes) meta = typeof row.notes === "string" ? JSON.parse(row.notes) : row.notes;
        } catch {}
        if (!existingClusterId && meta?.cluster_id) existingClusterId = String(meta.cluster_id);

        const rid = String(row.device_id || "").trim();
        if (!rid || seenDevices.has(rid)) continue;
        seenDevices.add(rid);
        clusterRows.push({
          device_id: rid,
          phone_model: meta?.phone_model || `Device [${rid.slice(-6).toUpperCase()}]`,
          peak_g: Number(meta?.peak_g) || 4.5,
          free_fall_ms: Number(meta?.free_fall_ms) || 350,
          confidence: Number(meta?.confidence) || 0.9,
          timestamp: row.created_at || nowIso,
          lat: rLat,
          lng: rLng,
          notes: meta?.notes || undefined,
        });
      }
    }

    if (Array.isArray(activeRes.data)) {
      for (const row of activeRes.data) {
        if (
          row.sos_type === "CIVIL_DEFENSE_SIREN" ||
          row.sos_type === "DTN_CACHE_CLEAR" ||
          row.sos_type === "COLLAPSE_DISPATCH"
        ) {
          continue;
        }
        const did = String(row.device_id || "").trim();
        if (!did || did.startsWith("ADMIN_")) continue;
        if (!isValidGps(row.lat, row.lng)) continue;
        if (haversineMeters(lat, lng, Number(row.lat), Number(row.lng)) <= ACTIVE_SCAN_RADIUS_M) {
          nearbyActiveIds.add(did);
        }
      }
    }
  } catch {}

  // Merge in-memory live citizens within 1.5km & in-memory collapse clusters within 100m
  for (const c of global.__NEERNETRA_CITIZENS__ || []) {
    if (isValidGps(c.lat, c.lng) && haversineMeters(lat, lng, Number(c.lat), Number(c.lng)) <= ACTIVE_SCAN_RADIUS_M) {
      if (c.device_uuid && !c.device_uuid.startsWith("ADMIN_")) nearbyActiveIds.add(c.device_uuid);
    }
  }

  const state = getGlobalState();
  for (const [cid, cl] of Object.entries(state.collapseClusters)) {
    if (cl.status === "RESOLVED_SAFE") continue;
    if (haversineMeters(cl.centroid_lat, cl.centroid_lng, lat, lng) <= CLUSTER_RADIUS_M) {
      const lastMs = Date.parse(cl.last_report_at) || 0;
      if (cl.status === "CONFIRMED_COLLAPSE" || nowMs - lastMs <= SIMULTANEOUS_WINDOW_MS) {
        if (!existingClusterId) existingClusterId = cid;
        for (const det of cl.reporting_devices_details || []) {
          if (!clusterRows.some((r) => r.device_id === det.device_id)) {
            clusterRows.push(det);
          }
        }
        for (const did of cl.reporting_devices) {
          nearbyActiveIds.add(did);
          if (!clusterRows.some((r) => r.device_id === did)) {
            clusterRows.push({
              device_id: did,
              phone_model: `Device [${did.slice(-6).toUpperCase()}]`,
              peak_g: cl.max_peak_g || 4.5,
              confidence: cl.average_confidence || 0.9,
              timestamp: cl.last_report_at,
              lat: cl.centroid_lat,
              lng: cl.centroid_lng,
            });
          }
        }
      }
    }
  }

  // Exact centroid computed from actual fallen phone positions
  const validReports = clusterRows.filter((r) => isValidGps(r.lat, r.lng));
  const centroidLat = Number(
    (validReports.reduce((s, r) => s + Number(r.lat), 0) / Math.max(1, validReports.length)).toFixed(6)
  );
  const centroidLng = Number(
    (validReports.reduce((s, r) => s + Number(r.lng), 0) / Math.max(1, validReports.length)).toFixed(6)
  );
  const clusterId =
    existingClusterId ||
    `clp_${centroidLat.toFixed(4).replace(/[.-]/g, "_")}_${centroidLng.toFixed(4).replace(/[.-]/g, "_")}`;

  const reportingDevices = clusterRows.map((r) => r.device_id);
  const quorumCount = reportingDevices.length;
  const maxPeakG = Math.max(...clusterRows.map((r) => Number(r.peak_g) || 0));
  const avgConfidence = Number(
    (clusterRows.reduce((s, r) => s + (Number(r.confidence) || 0.9), 0) / Math.max(1, clusterRows.length)).toFixed(2)
  );
  const suppliedActive = Number(body.active_sector_nodes || body.total_active_phones || 0);
  const activeSectorNodes = Math.max(3, quorumCount, nearbyActiveIds.size, Number.isFinite(suppliedActive) ? suppliedActive : 0);
  const quorumThreshold = computeCollapseThreshold(activeSectorNodes);
  const isConfirmed = quorumCount >= quorumThreshold;
  const areaName = String(body.area_name || body.zone_name || "").trim() || resolveAreaName(centroidLat, centroidLng);

  const firstDetectedAt = clusterRows
    .map((r) => r.timestamp)
    .filter(Boolean)
    .sort()[0] || nowIso;

  const clRecord = {
    cluster_id: clusterId,
    status: (isConfirmed ? "CONFIRMED_COLLAPSE" : "PENDING_QUORUM") as "CONFIRMED_COLLAPSE" | "PENDING_QUORUM",
    priority: isConfirmed ? "P1-CRITICAL" : "P2-HIGH",
    centroid_lat: centroidLat,
    centroid_lng: centroidLng,
    radius_meters: CLUSTER_RADIUS_M,
    reporting_devices: reportingDevices,
    reporting_devices_details: clusterRows,
    trapped_headcount: quorumCount,
    total_active_phones: activeSectorNodes,
    quorum_threshold: quorumThreshold,
    first_detected_at: firstDetectedAt,
    last_report_at: nowIso,
    max_peak_g: maxPeakG,
    average_confidence: avgConfidence,
    elapsed_seconds: Math.max(0, Math.round((nowMs - (Date.parse(firstDetectedAt) || nowMs)) / 1000)),
    dispatched: state.collapseClusters[clusterId]?.dispatched || false,
    dispatched_at: state.collapseClusters[clusterId]?.dispatched_at || null,
    area_name: areaName,
    disaster_type: "STRUCTURAL_COLLAPSE",
    disaster_title: isConfirmed
      ? `DISASTER CONFIRMED: ${quorumCount}/${activeSectorNodes} PHONES DROPPED`
      : `Kinetic Shock (${quorumCount}/${quorumThreshold} Phones)`,
    disaster_description: isConfirmed
      ? `${quorumCount} of ${activeSectorNodes} active devices dropped within 100m in ${areaName} (peak ${maxPeakG.toFixed(1)}G). Structural collapse confirmed.`
      : `${quorumCount} device(s) reported kinetic shock within 100m in ${areaName}. Awaiting ${quorumThreshold}-phone quorum.`,
    confirmation_evidence: `${quorumCount}/${quorumThreshold} devices within 100m (peak ${maxPeakG.toFixed(1)}G)`,
    is_confirmed: isConfirmed,
  };
  state.collapseClusters[clusterId] = clRecord;

  // Mirror real device into citizen radar (no fake phone number!)
  if (!global.__NEERNETRA_CITIZENS__) {
    global.__NEERNETRA_CITIZENS__ = [];
  }
  const existingCitIdx = global.__NEERNETRA_CITIZENS__.findIndex((c) => c.device_uuid === deviceUuid);
  const collCit: CitizenLocation = {
    id: `cit-${deviceUuid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    device_uuid: deviceUuid,
    name: phoneModel,
    phone: body.phone ? String(body.phone).trim() : "",
    lat,
    lng,
    is_live: true,
    last_seen_minutes_ago: 0,
    accuracy_radius_m: Number(body.accuracy) || 10,
    drift_radius_m: 0,
    battery_pct: Number.isFinite(Number(body.battery_pct)) ? Number(body.battery_pct) : 85,
    status: "SOS",
    sos_type: "COLLAPSE",
    mesh_hops: 0,
    zone_id: clusterId,
    medical_distress: "CRITICAL_INJURY",
  };
  if (existingCitIdx >= 0) {
    global.__NEERNETRA_CITIZENS__[existingCitIdx] = { ...global.__NEERNETRA_CITIZENS__[existingCitIdx], ...collCit };
  } else {
    global.__NEERNETRA_CITIZENS__.unshift(collCit);
  }

  // Persist SINGLE canonical COLLAPSE row to Supabase (awaited for Vercel reliability)
  let supabasePersisted = false;
  try {
    const { error } = await supabase.from("sos_alerts").insert([
      {
        device_id: deviceUuid,
        lat,
        lng,
        sos_type: "COLLAPSE",
        status: isConfirmed ? "CONFIRMED_COLLAPSE" : "PENDING_QUORUM",
        battery_level: collCit.battery_pct,
        notes: JSON.stringify({
          cluster_id: clusterId,
          phone_model: phoneModel,
          peak_g: peakG,
          confidence,
          free_fall_ms: freeFallMs,
          area_name: areaName,
          total_active_phones: activeSectorNodes,
          quorum_threshold: quorumThreshold,
          notes: deviceReport.notes,
          timestamp: nowIso,
        }),
      },
    ]);
    supabasePersisted = !error;
  } catch {}

  // If quorum confirmed, broadcast emergency siren (awaited!)
  if (isConfirmed) {
    const emergencyMessage = `STRUCTURAL COLLAPSE CONFIRMED in ${areaName}: ${quorumCount}/${activeSectorNodes} phones dropped simultaneously within 100m (${centroidLat.toFixed(5)}°N, ${centroidLng.toFixed(5)}°E). Evacuate vicinity immediately.`;
    if (!global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
      global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__ = new Map();
    }
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set(clusterId, {
      zone_id: clusterId,
      zone_name: areaName,
      is_active: true,
      dispatched_at: nowIso,
      authorized_by: "Structural Collapse Quorum Engine",
      target_devices_count: activeSectorNodes,
      cell_broadcast_channels: ["CB-4370 (Govt Emergency Civic Alarm)", "CB-919 (NDRF Audio Alert)"],
      mobile_audio_action: "FORCE_MAX_VOLUME_EMERGENCY_SIREN_AND_VIBRATION",
      vibration_pattern: [1000, 400, 1000, 400, 1500],
      emergency_message: emergencyMessage,
    });

    try {
      await supabase.from("sos_alerts").insert([
        {
          device_id: "ADMIN_SIREN_DISPATCH",
          lat: centroidLat,
          lng: centroidLng,
          sos_type: "CIVIL_DEFENSE_SIREN",
          status: "ACTIVE_SIREN",
          battery_level: 100,
          notes: JSON.stringify({
            zone_id: clusterId,
            zone_name: areaName,
            action: "BROADCAST_ALL",
            is_universal: true,
            authorized_by: "Structural Collapse Quorum Engine",
            message: emergencyMessage,
            dispatched_at: nowIso,
          }),
        },
      ]);
    } catch {}
  }

  proxyToBackend<any>("/api/collapse/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      cluster_id: clusterId,
      status: clRecord.status,
      cluster_status: clRecord.status,
      area_name: areaName,
      disaster_type: clRecord.disaster_type,
      disaster_title: clRecord.disaster_title,
      disaster_description: clRecord.disaster_description,
      confirmation_evidence: clRecord.confirmation_evidence,
      centroid_lat: centroidLat,
      centroid_lng: centroidLng,
      radius_meters: CLUSTER_RADIUS_M,
      quorum_count: quorumCount,
      affected_count: quorumCount,
      total_active_phones: activeSectorNodes,
      quorum_threshold: quorumThreshold,
      quorum_reached: isConfirmed,
      is_confirmed: isConfirmed,
      directive_broadcast_active: isConfirmed,
      reporting_devices_count: quorumCount,
      reporting_devices: reportingDevices,
      reporting_devices_details: clusterRows,
      peak_g: maxPeakG,
      free_fall_ms: freeFallMs,
      supabase_persisted: supabasePersisted,
      message: clRecord.disaster_description,
    },
    { headers: corsHeaders }
  );
}
