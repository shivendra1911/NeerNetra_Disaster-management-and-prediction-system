import { NextRequest, NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  DeviceFallReport,
  isValidGps,
  haversineMeters,
  computeCollapseThreshold,
  isCountableActiveDevice,
} from "@/lib/sentinelState";
import { loadCollapseState, saveCollapseState } from "@/lib/sentinelStateStore";
import { isFirestoreConfigured, loadFirestoreStateDoc } from "@/lib/firestoreStore";
import { CitizenLocation } from "@/lib/types";
import { resolveAreaName } from "@/lib/areaResolver";
import { checkRateLimit } from "@/lib/security";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

export const dynamic = "force-dynamic";

declare global {
  var __NEERNETRA_MOBILE_SIREN_DISPATCHES__: Map<string, MobileSirenRecord> | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

const CLUSTER_RADIUS_M = 100;
const SIMULTANEOUS_WINDOW_MS = 120_000; // 2 min window to correlate simultaneous drops
const ACTIVE_SCAN_RADIUS_M = 1500;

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

  // Accept both device_uuid (RN/web) and device_id (native Android background service)
  const deviceUuid =
    String(body.device_uuid || body.device_id || "").trim() ||
    `col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  const peakG = Number.isFinite(Number(body.peak_g)) ? Number(body.peak_g) : 4.5;
  const freeFallMs = Number.isFinite(Number(body.free_fall_ms)) ? Number(body.free_fall_ms) : 350;
  const confidence = Number.isFinite(Number(body.confidence)) ? Math.min(1, Math.max(0, Number(body.confidence))) : 0.94;
  const isSimulated = Boolean(body.simulate) || !isCountableActiveDevice(deviceUuid);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const phoneModel =
    String(body.phone_model || body.device_model || "").trim() ||
    `Device [${deviceUuid.slice(-6).toUpperCase()}]`;

  const persisted = await loadCollapseState(true);

  // Respect recent device safe-cancellation cooldown (avoid immediate re-trigger loops from stray sensor echo)
  const deviceSafeAt = persisted.resolved_devices[deviceUuid] || 0;
  if (!isSimulated && deviceSafeAt > 0 && nowMs - deviceSafeAt < 10_000) {
    return NextResponse.json(
      { success: true, ignored: true, reason: "recent_safe_confirmation" },
      { headers: corsHeaders }
    );
  }

  // Drop expired reports & collect nearby real active devices for 1/3rd population denominator
  const resetAllMs = persisted.reset_all_ms || 0;
  persisted.reports = persisted.reports.filter((r) => {
    if (resetAllMs > 0 && r.row_ms <= resetAllMs) return false;
    if (r.cluster_id && (persisted.resolved_clusters[r.cluster_id] || 0) >= r.row_ms) return false;
    if ((persisted.resolved_devices[r.device_id] || 0) >= r.row_ms) return false;
    return nowMs - r.row_ms <= 30 * 60_000;
  });

  // Check if this report joins an existing active cluster within 100m & 2 min window (or confirmed cluster within 30 min)
  let existingClusterId: string | null = body.cluster_id ? String(body.cluster_id).trim() : null;
  const matchingReportsMap = new Map<string, DeviceFallReport>();
  let wasAlreadyConfirmed = false;

  for (const r of persisted.reports) {
    if (haversineMeters(lat, lng, r.lat, r.lng) > CLUSTER_RADIUS_M) continue;
    if (nowMs - r.row_ms > SIMULTANEOUS_WINDOW_MS) continue;
    if (!existingClusterId && r.cluster_id) existingClusterId = r.cluster_id;
    matchingReportsMap.set(r.device_id, {
      device_id: r.device_id,
      phone_model: r.phone_model,
      peak_g: r.peak_g,
      free_fall_ms: r.free_fall_ms,
      confidence: r.confidence,
      timestamp: r.timestamp,
      lat: r.lat,
      lng: r.lng,
      notes: r.notes,
    });
  }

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
  matchingReportsMap.set(deviceUuid, deviceReport);

  const clusterRows = Array.from(matchingReportsMap.values());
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

  const state = getGlobalState();
  wasAlreadyConfirmed = Boolean(
    state.collapseClusters[clusterId]?.status === "CONFIRMED_COLLAPSE" ||
      global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__?.get(clusterId)?.is_active
  );

  // Genuine active device denominator (never inflated by ADMIN_, PEER_NODE_, sim_ls_, or cleared DTN!)
  const nearbyActiveIds = new Set<string>();
  for (const c of global.__NEERNETRA_CITIZENS__ || []) {
    if (
      !c.is_cached_dtn &&
      isCountableActiveDevice(c.device_uuid) &&
      isValidGps(c.lat, c.lng) &&
      haversineMeters(centroidLat, centroidLng, Number(c.lat), Number(c.lng)) <= ACTIVE_SCAN_RADIUS_M
    ) {
      nearbyActiveIds.add(c.device_uuid);
    }
  }
  if (isFirestoreConfigured()) {
    try {
      const dtn = await loadFirestoreStateDoc<{ entries?: any[]; clear_epoch_ms?: number }>("dtn_cache");
      const clearEp = Number(dtn.data?.clear_epoch_ms) || 0;
      for (const e of dtn.data?.entries || []) {
        if (
          e?.device_uuid &&
          e.captured_at_ms > clearEp &&
          nowMs - e.captured_at_ms <= 30 * 60_000 &&
          isCountableActiveDevice(e.device_uuid) &&
          isValidGps(e.lat, e.lng) &&
          haversineMeters(centroidLat, centroidLng, Number(e.lat), Number(e.lng)) <= ACTIVE_SCAN_RADIUS_M
        ) {
          nearbyActiveIds.add(String(e.device_uuid));
        }
      }
    } catch {}
  }
  for (const r of clusterRows) {
    nearbyActiveIds.add(r.device_id);
  }

  const reportingDevices = clusterRows.map((r) => r.device_id);
  const quorumCount = reportingDevices.length;
  const suppliedActive = Number(body.active_sector_nodes || body.total_active_phones || 0);
  const activeSectorNodes = Math.max(
    3,
    quorumCount,
    nearbyActiveIds.size,
    Number.isFinite(suppliedActive) ? Math.floor(suppliedActive) : 0
  );
  const quorumThreshold = computeCollapseThreshold(activeSectorNodes);
  const isConfirmed = quorumCount >= quorumThreshold;
  const maxPeakG = Math.max(...clusterRows.map((r) => Number(r.peak_g) || 0));
  const avgConfidence = Number(
    (clusterRows.reduce((s, r) => s + (Number(r.confidence) || 0.9), 0) / Math.max(1, clusterRows.length)).toFixed(2)
  );
  const areaName = String(body.area_name || body.zone_name || "").trim() || resolveAreaName(centroidLat, centroidLng);

  // Replace previous report from same device inside persisted state (prevents duplicate spam!)
  persisted.reports = persisted.reports.filter(
    (r) => !(r.device_id === deviceUuid && haversineMeters(centroidLat, centroidLng, r.lat, r.lng) <= CLUSTER_RADIUS_M)
  );
  persisted.reports.push({
    device_id: deviceUuid,
    phone_model: phoneModel,
    lat,
    lng,
    peak_g: peakG,
    free_fall_ms: freeFallMs,
    confidence,
    timestamp: nowIso,
    row_ms: nowMs,
    cluster_id: clusterId,
    area_name: areaName,
    total_active_phones: activeSectorNodes,
    simulated: isSimulated,
    notes: deviceReport.notes,
  });
  // Un-mark this cluster from resolved if a brand-new report arrives after resolve
  if (persisted.resolved_clusters[clusterId] && nowMs > persisted.resolved_clusters[clusterId]) {
    delete persisted.resolved_clusters[clusterId];
  }
  const savedOk = await saveCollapseState(persisted);

  const firstDetectedAt = clusterRows.map((r) => r.timestamp).filter(Boolean).sort()[0] || nowIso;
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
    dispatched: Boolean(persisted.dispatches[clusterId]),
    dispatched_at: persisted.dispatches[clusterId] || null,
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

  // Only emit/update siren when transitioning to CONFIRMED_COLLAPSE (never re-timestamp on 4th/5th report!)
  if (isConfirmed && !wasAlreadyConfirmed) {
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
  }

  proxyToBackend<any>("/api/collapse/event", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, device_uuid: deviceUuid }),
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
      supabase_persisted: savedOk,
      message: clRecord.disaster_description,
    },
    { headers: corsHeaders }
  );
}
