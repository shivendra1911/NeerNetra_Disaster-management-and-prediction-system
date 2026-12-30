import { NextResponse } from "next/server";
import {
  getGlobalState,
  proxyToBackend,
  DeviceFallReport,
  isValidGps,
  haversineMeters,
  computeCollapseThreshold,
} from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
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

interface RawCollapseReport extends DeviceFallReport {
  rowMs: number;
  rowStatus: string;
  cluster_id_hint?: string;
  area_name_hint?: string;
  total_active_hint?: number;
}

export async function GET() {
  // 1. Optional local FastAPI backend when explicitly configured
  const backendData = await proxyToBackend<any>("/api/collapse/active-clusters");
  if (backendData && Array.isArray(backendData.clusters) && backendData.clusters.length > 0) {
    const enriched = backendData.clusters.map((c: any) => {
      const count = c.trapped_headcount || (c.reporting_devices ? c.reporting_devices.length : 1);
      const totalPhones = Math.max(3, Number(c.total_active_phones || c.active_sector_nodes || count));
      const thr = Number(c.quorum_threshold || computeCollapseThreshold(totalPhones));
      const isConfirmed = c.status === "CONFIRMED_COLLAPSE" || count >= thr;
      const area = c.area_name || resolveAreaName(c.centroid_lat, c.centroid_lng);
      return {
        ...c,
        total_active_phones: totalPhones,
        quorum_threshold: thr,
        area_name: area,
        is_confirmed: isConfirmed,
        disaster_type: "STRUCTURAL_COLLAPSE",
        disaster_title: isConfirmed
          ? `DISASTER CONFIRMED: ${count}/${totalPhones} PHONES DROPPED`
          : `Kinetic Shock (${count}/${thr} Phones)`,
        disaster_description: isConfirmed
          ? `${count} of ${totalPhones} active devices dropped within 100m in ${area}. Structural collapse confirmed.`
          : `${count} device(s) reported kinetic shock within 100m in ${area}. Awaiting ${thr}-phone quorum.`,
        confirmation_evidence: `${count}/${thr} devices within 100m impact radius`,
      };
    });
    return NextResponse.json({ ...backendData, clusters: enriched }, { headers: corsHeaders });
  }

  // 2. Build authoritative clusters from Supabase + in-memory state (survives Vercel cold starts!)
  const nowMs = Date.now();
  const cutoffIso = new Date(nowMs - CONFIRMED_RETENTION_MS).toISOString();
  const reports: RawCollapseReport[] = [];
  const activeDevices: Array<{ id: string; lat: number; lng: number }> = [];
  const dispatchedMap = new Map<string, string>();
  const resolvedClusterIds = new Set<string>();
  let globalResetMs = 0;

  try {
    const [resetRes, collapseRes, dispatchRes, activeRes] = await Promise.all([
      supabase
        .from("sos_alerts")
        .select("created_at, notes")
        .eq("sos_type", "CIVIL_DEFENSE_SIREN")
        .eq("status", "HALTED_SIREN")
        .gte("created_at", cutoffIso)
        .order("created_at", { ascending: false })
        .limit(20),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, status, notes, created_at")
        .eq("sos_type", "COLLAPSE")
        .neq("status", "RESOLVED_SAFE")
        .gte("created_at", cutoffIso)
        .order("created_at", { ascending: false })
        .limit(250),
      supabase
        .from("sos_alerts")
        .select("notes, created_at")
        .eq("sos_type", "COLLAPSE_DISPATCH")
        .gte("created_at", cutoffIso)
        .limit(50),
      supabase
        .from("sos_alerts")
        .select("device_id, lat, lng, sos_type")
        .gte("created_at", cutoffIso)
        .limit(500),
    ]);

    if (Array.isArray(resetRes.data)) {
      for (const r of resetRes.data) {
        const ms = Date.parse(r.created_at) || 0;
        try {
          const parsed = typeof r.notes === "string" ? JSON.parse(r.notes) : r.notes;
          if (parsed?.action === "RESET_ALL" || parsed?.zone_id === "collapse_sectors") {
            if (ms > globalResetMs) globalResetMs = ms;
          } else if (parsed?.zone_id) {
            resolvedClusterIds.add(String(parsed.zone_id));
          }
        } catch {}
      }
    }

    if (Array.isArray(dispatchRes.data)) {
      for (const d of dispatchRes.data) {
        try {
          const parsed = typeof d.notes === "string" ? JSON.parse(d.notes) : d.notes;
          if (parsed?.cluster_id) dispatchedMap.set(String(parsed.cluster_id), d.created_at);
        } catch {}
      }
    }

    if (Array.isArray(collapseRes.data)) {
      for (const row of collapseRes.data) {
        const rowMs = Date.parse(row.created_at) || 0;
        if (globalResetMs > 0 && rowMs <= globalResetMs) continue;
        if (!isValidGps(row.lat, row.lng)) continue;
        let meta: any = {};
        try {
          if (row.notes) meta = typeof row.notes === "string" ? JSON.parse(row.notes) : row.notes;
        } catch {}
        if (meta?.cluster_id && resolvedClusterIds.has(String(meta.cluster_id))) continue;
        const devId = String(row.device_id || "").trim();
        if (!devId) continue;

        reports.push({
          device_id: devId,
          phone_model: meta?.phone_model || `Device [${devId.slice(-6).toUpperCase()}]`,
          peak_g: Number(meta?.peak_g) || 4.5,
          free_fall_ms: Number(meta?.free_fall_ms) || 350,
          confidence: Number(meta?.confidence) || 0.9,
          timestamp: row.created_at || new Date(rowMs).toISOString(),
          lat: Number(row.lat),
          lng: Number(row.lng),
          notes: meta?.notes,
          rowMs,
          rowStatus: String(row.status || "PENDING_QUORUM"),
          cluster_id_hint: meta?.cluster_id ? String(meta.cluster_id) : undefined,
          area_name_hint: meta?.area_name ? String(meta.area_name) : undefined,
          total_active_hint: Number(meta?.total_active_phones) || undefined,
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
        if (!did || did.startsWith("ADMIN_") || !isValidGps(row.lat, row.lng)) continue;
        activeDevices.push({ id: did, lat: Number(row.lat), lng: Number(row.lng) });
      }
    }
  } catch {}

  // Also merge in-memory clusters so reports remain visible even during brief DB latency
  const state = getGlobalState();
  for (const cl of Object.values(state.collapseClusters)) {
    if (cl.status === "RESOLVED_SAFE" || resolvedClusterIds.has(cl.cluster_id)) continue;
    if (cl.dispatched && cl.dispatched_at) dispatchedMap.set(cl.cluster_id, cl.dispatched_at);
    const details = cl.reporting_devices_details || [];
    for (const det of details) {
      const detMs = Date.parse(det.timestamp) || nowMs;
      if (globalResetMs > 0 && detMs <= globalResetMs) continue;
      if (!isValidGps(det.lat ?? cl.centroid_lat, det.lng ?? cl.centroid_lng)) continue;
      reports.push({
        ...det,
        lat: Number(det.lat ?? cl.centroid_lat),
        lng: Number(det.lng ?? cl.centroid_lng),
        rowMs: detMs,
        rowStatus: cl.status,
        cluster_id_hint: cl.cluster_id,
        area_name_hint: cl.area_name,
        total_active_hint: cl.total_active_phones,
      });
    }
  }

  for (const c of global.__NEERNETRA_CITIZENS__ || []) {
    if (c.device_uuid && !c.device_uuid.startsWith("ADMIN_") && isValidGps(c.lat, c.lng)) {
      activeDevices.push({ id: c.device_uuid, lat: Number(c.lat), lng: Number(c.lng) });
    }
  }

  // Sort oldest→newest so cluster IDs stay deterministic and 100m clustering groups accurately
  reports.sort((a, b) => a.rowMs - b.rowMs);

  interface Bucket {
    cluster_id: string;
    reportsByDevice: Map<string, RawCollapseReport>;
    firstMs: number;
    lastMs: number;
    anyConfirmed: boolean;
    areaHint?: string;
    totalActiveHint: number;
  }

  const buckets: Bucket[] = [];
  for (const rep of reports) {
    // Drop expired unconfirmed reports older than 2 min (keep confirmed clusters for 30 min!)
    if (rep.rowStatus !== "CONFIRMED_COLLAPSE" && nowMs - rep.rowMs > CONFIRMED_RETENTION_MS) continue;

    let match: Bucket | null = null;
    for (const b of buckets) {
      const vals = Array.from(b.reportsByDevice.values());
      const cLat = vals.reduce((s, r) => s + Number(r.lat), 0) / vals.length;
      const cLng = vals.reduce((s, r) => s + Number(r.lng), 0) / vals.length;
      if (haversineMeters(cLat, cLng, Number(rep.lat), Number(rep.lng)) <= CLUSTER_RADIUS_M) {
        if (b.anyConfirmed || rep.rowStatus === "CONFIRMED_COLLAPSE" || Math.abs(rep.rowMs - b.lastMs) <= SIMULTANEOUS_WINDOW_MS) {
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
        anyConfirmed: rep.rowStatus === "CONFIRMED_COLLAPSE",
        areaHint: rep.area_name_hint,
        totalActiveHint: rep.total_active_hint || 0,
      };
      buckets.push(match);
    }

    match.reportsByDevice.set(rep.device_id, rep);
    if (rep.rowMs < match.firstMs) match.firstMs = rep.rowMs;
    if (rep.rowMs > match.lastMs) match.lastMs = rep.rowMs;
    if (rep.rowStatus === "CONFIRMED_COLLAPSE") match.anyConfirmed = true;
    if (!match.areaHint && rep.area_name_hint) match.areaHint = rep.area_name_hint;
    if ((rep.total_active_hint || 0) > match.totalActiveHint) match.totalActiveHint = rep.total_active_hint || 0;
  }

  const clustersList = buckets
    .map((b) => {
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
      const isConfirmed = b.anyConfirmed || quorumCount >= quorumThreshold;

      // Expire unconfirmed single/double drop noise older than 10 minutes
      if (!isConfirmed && nowMs - b.lastMs > 10 * 60_000) return null;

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
        reporting_devices_details: details.map(({ rowMs: _, rowStatus: __, cluster_id_hint: ___, area_name_hint: ____, total_active_hint: _____, ...clean }) => clean),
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
        is_confirmed: isConfirmed,
        disaster_type: "STRUCTURAL_COLLAPSE",
        disaster_title: isConfirmed
          ? `DISASTER CONFIRMED: ${quorumCount}/${totalPhones} PHONES DROPPED`
          : `Kinetic Shock (${quorumCount}/${quorumThreshold} Phones)`,
        disaster_description: isConfirmed
          ? `${quorumCount} of ${totalPhones} active devices dropped within 100m in ${area} (peak ${maxPeakG.toFixed(1)}G). Structural collapse confirmed.`
          : `${quorumCount} device(s) reported kinetic shock within 100m in ${area}. Awaiting ${quorumThreshold}-phone quorum.`,
        confirmation_evidence: `${quorumCount}/${quorumThreshold} devices within 100m (peak ${maxPeakG.toFixed(1)}G)`,
      };
    })
    .filter(Boolean) as any[];

  clustersList.sort((a, b) => {
    if (a.is_confirmed !== b.is_confirmed) return a.is_confirmed ? -1 : 1;
    return Date.parse(b.last_report_at) - Date.parse(a.last_report_at);
  });

  return NextResponse.json(
    {
      total_active_clusters: clustersList.length,
      confirmed_clusters_count: clustersList.filter((c) => c.is_confirmed).length,
      clusters: clustersList,
    },
    { headers: corsHeaders }
  );
}
