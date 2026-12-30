import { NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  DeviceFallReport,
  isValidGps,
  haversineMeters,
  computeCollapseThreshold,
  isCountableActiveDevice,
} from "@/lib/sentinelState";
import { loadCollapseState } from "@/lib/sentinelStateStore";
import { resolveAreaName } from "@/lib/areaResolver";

export const dynamic = "force-dynamic";

const CLUSTER_RADIUS_M = 100;
const SIMULTANEOUS_WINDOW_MS = 120_000;
const CONFIRMED_RETENTION_MS = 30 * 60_000;
const ACTIVE_SCAN_RADIUS_M = 1500;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

interface RawRep extends DeviceFallReport {
  rowMs: number;
  cluster_id_hint?: string;
  area_name_hint?: string;
  total_active_hint?: number;
}

export async function GET() {
  const backendData = await proxyToBackend<any>("/api/collapse/active-clusters");
  if (backendData && Array.isArray(backendData.clusters) && backendData.clusters.length > 0) {
    return NextResponse.json(backendData, { headers: corsHeaders });
  }

  const nowMs = Date.now();
  const persisted = await loadCollapseState(false);
  const resetAllMs = persisted.reset_all_ms || 0;
  const resolvedClusters = persisted.resolved_clusters || {};
  const resolvedDevices = persisted.resolved_devices || {};
  const dispatchedMap = new Map<string, string>(Object.entries(persisted.dispatches || {}));

  const reports: RawRep[] = [];
  for (const r of persisted.reports || []) {
    if (resetAllMs > 0 && r.row_ms <= resetAllMs) continue;
    if (r.cluster_id && (resolvedClusters[r.cluster_id] || 0) >= r.row_ms) continue;
    if ((resolvedDevices[r.device_id] || 0) >= r.row_ms) continue;
    if (nowMs - r.row_ms > CONFIRMED_RETENTION_MS) continue;
    if (!isValidGps(r.lat, r.lng)) continue;
    reports.push({
      device_id: r.device_id,
      phone_model: r.phone_model,
      peak_g: r.peak_g,
      free_fall_ms: r.free_fall_ms,
      confidence: r.confidence,
      timestamp: r.timestamp,
      lat: r.lat,
      lng: r.lng,
      notes: r.notes,
      rowMs: r.row_ms,
      cluster_id_hint: r.cluster_id,
      area_name_hint: r.area_name,
      total_active_hint: r.total_active_phones,
    });
  }

  // Merge active countable citizens from RAM for dynamic denominator
  const activeDevices: Array<{ id: string; lat: number; lng: number }> = [];
  for (const c of (global as any).__NEERNETRA_CITIZENS__ || []) {
    if (
      c?.device_uuid &&
      !c.is_cached_dtn &&
      isCountableActiveDevice(c.device_uuid) &&
      isValidGps(c.lat, c.lng)
    ) {
      activeDevices.push({ id: String(c.device_uuid), lat: Number(c.lat), lng: Number(c.lng) });
    }
  }

  reports.sort((a, b) => a.rowMs - b.rowMs);

  interface Bucket {
    cluster_id: string;
    reportsByDevice: Map<string, RawRep>;
    firstMs: number;
    lastMs: number;
    areaHint?: string;
    totalActiveHint: number;
  }

  const buckets: Bucket[] = [];
  for (const rep of reports) {
    let match: Bucket | null = null;
    for (const b of buckets) {
      const vals = Array.from(b.reportsByDevice.values());
      const cLat = vals.reduce((s, r) => s + Number(r.lat), 0) / vals.length;
      const cLng = vals.reduce((s, r) => s + Number(r.lng), 0) / vals.length;
      if (haversineMeters(cLat, cLng, Number(rep.lat), Number(rep.lng)) <= CLUSTER_RADIUS_M) {
        if (Math.abs(rep.rowMs - b.lastMs) <= SIMULTANEOUS_WINDOW_MS) {
          match = b;
          break;
        }
      }
    }
    if (!match) {
      const latVal = Number(rep.lat);
      const lngVal = Number(rep.lng);
      match = {
        cluster_id:
          rep.cluster_id_hint ||
          `clp_${latVal.toFixed(4).replace(/[.-]/g, "_")}_${lngVal.toFixed(4).replace(/[.-]/g, "_")}`,
        reportsByDevice: new Map(),
        firstMs: rep.rowMs,
        lastMs: rep.rowMs,
        areaHint: rep.area_name_hint,
        totalActiveHint: rep.total_active_hint || 0,
      };
      buckets.push(match);
    }
    match.reportsByDevice.set(rep.device_id, rep);
    if (rep.rowMs < match.firstMs) match.firstMs = rep.rowMs;
    if (rep.rowMs > match.lastMs) match.lastMs = rep.rowMs;
    if (!match.areaHint && rep.area_name_hint) match.areaHint = rep.area_name_hint;
    if ((rep.total_active_hint || 0) > match.totalActiveHint) match.totalActiveHint = rep.total_active_hint || 0;
  }

  const clustersList = buckets
    .map((b) => {
      // Skip clusters explicitly resolved AFTER their latest report
      if ((resolvedClusters[b.cluster_id] || 0) >= b.lastMs) return null;

      const details = Array.from(b.reportsByDevice.values());
      const centroidLat = Number(
        (details.reduce((s, r) => s + Number(r.lat), 0) / details.length).toFixed(6)
      );
      const centroidLng = Number(
        (details.reduce((s, r) => s + Number(r.lng), 0) / details.length).toFixed(6)
      );
      const nearbyIds = new Set<string>(details.map((d) => d.device_id));
      for (const dev of activeDevices) {
        if (haversineMeters(centroidLat, centroidLng, dev.lat, dev.lng) <= ACTIVE_SCAN_RADIUS_M) {
          nearbyIds.add(dev.id);
        }
      }

      const quorumCount = details.length;
      const totalPhones = Math.max(3, quorumCount, nearbyIds.size, b.totalActiveHint);
      const quorumThreshold = computeCollapseThreshold(totalPhones);
      // Dynamically re-evaluated: if one user confirms SAFE and drops count < threshold, collapse un-confirms immediately!
      const isConfirmed = quorumCount >= quorumThreshold;

      // Drop unconfirmed noise older than 2-minute simultaneous correlation window!
      if (!isConfirmed && nowMs - b.lastMs > SIMULTANEOUS_WINDOW_MS) return null;

      const maxPeakG = Math.max(...details.map((d) => Number(d.peak_g) || 0));
      const avgConf = Number(
        (details.reduce((s, d) => s + (Number(d.confidence) || 0.9), 0) / details.length).toFixed(2)
      );
      const area = b.areaHint || resolveAreaName(centroidLat, centroidLng);
      const dispatchedAt = dispatchedMap.get(b.cluster_id) || null;

      return {
        cluster_id: b.cluster_id,
        status: isConfirmed ? "CONFIRMED_COLLAPSE" : "PENDING_QUORUM",
        priority: isConfirmed ? "P1-CRITICAL" : "P2-HIGH",
        centroid_lat: centroidLat,
        centroid_lng: centroidLng,
        radius_meters: CLUSTER_RADIUS_M,
        reporting_devices: details.map((d) => d.device_id),
        reporting_devices_details: details,
        trapped_headcount: quorumCount,
        total_active_phones: totalPhones,
        quorum_threshold: quorumThreshold,
        first_detected_at: new Date(b.firstMs).toISOString(),
        last_report_at: new Date(b.lastMs).toISOString(),
        max_peak_g: maxPeakG,
        average_confidence: avgConf,
        elapsed_seconds: Math.max(0, Math.round((nowMs - b.firstMs) / 1000)),
        dispatched: Boolean(dispatchedAt),
        dispatched_at: dispatchedAt,
        area_name: area,
        disaster_type: "STRUCTURAL_COLLAPSE",
        disaster_title: isConfirmed
          ? `DISASTER CONFIRMED: ${quorumCount}/${totalPhones} PHONES DROPPED`
          : `Kinetic Shock (${quorumCount}/${quorumThreshold} Phones)`,
        disaster_description: isConfirmed
          ? `${quorumCount} of ${totalPhones} active devices dropped within 100m in ${area} (peak ${maxPeakG.toFixed(1)}G). Structural collapse confirmed.`
          : `${quorumCount} device(s) reported kinetic shock within 100m in ${area}. Awaiting ${quorumThreshold}-phone quorum.`,
        confirmation_evidence: `${quorumCount}/${quorumThreshold} devices within 100m (peak ${maxPeakG.toFixed(1)}G)`,
        is_confirmed: isConfirmed,
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .sort((a, b) => {
      if (a.is_confirmed !== b.is_confirmed) return a.is_confirmed ? -1 : 1;
      return b.trapped_headcount - a.trapped_headcount;
    });

  // Mirror cleanly into RAM cache
  const state = getGlobalState();
  state.collapseClusters = {};
  for (const cl of clustersList) {
    state.collapseClusters[cl.cluster_id] = cl as any;
  }

  return NextResponse.json(
    {
      total_active_clusters: clustersList.length,
      confirmed_clusters_count: clustersList.filter((c) => c.is_confirmed).length,
      clusters: clustersList,
    },
    { headers: corsHeaders }
  );
}
