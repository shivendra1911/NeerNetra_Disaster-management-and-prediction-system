import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, proxyToBackend, computeCollapseThreshold } from "@/lib/sentinelState";
import { loadCollapseState, saveCollapseState } from "@/lib/sentinelStateStore";
import { CitizenLocation } from "@/lib/types";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

export const dynamic = "force-dynamic";

declare global {
  var __NEERNETRA_MOBILE_SIREN_DISPATCHES__: Map<string, MobileSirenRecord> | undefined;
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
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

  const deviceUuid = body.device_uuid ? String(body.device_uuid).trim() : "";
  const clusterId = body.cluster_id ? String(body.cluster_id).trim() : "";
  const cancelCluster = Boolean(body.cancel_cluster);
  const resetAll = Boolean(body.reset || body.reset_all);
  const nowMs = Date.now();

  const persisted = await loadCollapseState(true);
  const affectedClusters: string[] = [];

  if (resetAll) {
    persisted.reset_all_ms = nowMs;
    persisted.reports = [];
    persisted.resolved_clusters = {};
    persisted.dispatches = {};
    affectedClusters.push("ALL_RESET");
  } else {
    if (deviceUuid) {
      persisted.resolved_devices[deviceUuid] = nowMs;
      // Remove device from any matching reports
      for (const r of persisted.reports) {
        if (r.device_id === deviceUuid && r.cluster_id) {
          affectedClusters.push(r.cluster_id);
        }
      }
      persisted.reports = persisted.reports.filter((r) => r.device_id !== deviceUuid);
    }

    if (clusterId && (cancelCluster || !deviceUuid)) {
      persisted.resolved_clusters[clusterId] = nowMs;
      persisted.reports = persisted.reports.filter((r) => r.cluster_id !== clusterId);
      affectedClusters.push(clusterId);
    } else if (cancelCluster && deviceUuid) {
      // Cancel every cluster this user was part of (cleans simulated PEER_NODE_ALPHA/BETA too!)
      for (const cid of Array.from(new Set(affectedClusters))) {
        persisted.resolved_clusters[cid] = nowMs;
        persisted.reports = persisted.reports.filter((r) => r.cluster_id !== cid);
      }
    }
  }

  const uniqueAffected = Array.from(new Set(affectedClusters));
  const savedOk = await saveCollapseState(persisted);

  // Update in-memory state + silence mobile siren dispatches for affected/downgraded clusters
  const state = getGlobalState();
  if (resetAll) {
    state.collapseClusters = {};
  } else {
    for (const cid of uniqueAffected) {
      if (cid === clusterId && (cancelCluster || !deviceUuid)) {
        delete state.collapseClusters[cid];
      } else if (state.collapseClusters[cid]) {
        const cl = state.collapseClusters[cid];
        if (cancelCluster) {
          delete state.collapseClusters[cid];
        } else {
          cl.reporting_devices = cl.reporting_devices.filter((d) => d !== deviceUuid);
          cl.reporting_devices_details = (cl.reporting_devices_details || []).filter((d) => d.device_id !== deviceUuid);
          cl.trapped_headcount = cl.reporting_devices.length;
          const thr = computeCollapseThreshold(cl.total_active_phones || 3);
          if (cl.reporting_devices.length === 0) {
            delete state.collapseClusters[cid];
          } else if (cl.reporting_devices.length < thr) {
            cl.status = "PENDING_QUORUM";
            cl.priority = "P2-HIGH";
            cl.is_confirmed = false;
          }
        }
      }
    }
  }

  if (global.__NEERNETRA_CITIZENS__) {
    if (resetAll) {
      global.__NEERNETRA_CITIZENS__ = global.__NEERNETRA_CITIZENS__.filter((c) => c.sos_type !== "COLLAPSE");
    } else if (deviceUuid) {
      const idx = global.__NEERNETRA_CITIZENS__.findIndex((c) => c.device_uuid === deviceUuid);
      if (idx >= 0) {
        global.__NEERNETRA_CITIZENS__[idx].status = "SAFE";
        global.__NEERNETRA_CITIZENS__[idx].medical_distress = "NONE";
        global.__NEERNETRA_CITIZENS__[idx].sos_type = "SAFE CONFIRMATION";
      }
    }
  }

  if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.forEach((rec, key) => {
      if (
        (resetAll && key.startsWith("clp_")) ||
        uniqueAffected.includes(key)
      ) {
        const cl = state.collapseClusters[key];
        if (resetAll || !cl || cl.status !== "CONFIRMED_COLLAPSE") {
          rec.is_active = false;
          global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__!.set(key, rec);
        }
      }
    });
  }

  proxyToBackend<any>("/api/collapse/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      status: "CANCELLED",
      persisted: savedOk,
      message: resetAll ? "All collapse clusters reset." : "Collapse alert cancelled cleanly.",
      affected_clusters: uniqueAffected,
    },
    { headers: corsHeaders }
  );
}
