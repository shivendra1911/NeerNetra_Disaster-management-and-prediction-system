import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, proxyToBackend, computeCollapseThreshold } from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";
import { CitizenLocation } from "@/lib/types";
import type { MobileSirenRecord } from "@/app/api/mobile/siren-dispatch/route";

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
  const resetAll = Boolean(body.reset);
  const nowIso = new Date().toISOString();

  // 1. Update citizen status in active radar store
  if (global.__NEERNETRA_CITIZENS__) {
    if (resetAll) {
      global.__NEERNETRA_CITIZENS__ = global.__NEERNETRA_CITIZENS__.filter(
        (c) => c.sos_type !== "COLLAPSE"
      );
    } else if (deviceUuid) {
      const citIdx = global.__NEERNETRA_CITIZENS__.findIndex((c) => c.device_uuid === deviceUuid);
      if (citIdx >= 0) {
        global.__NEERNETRA_CITIZENS__[citIdx].status = "SAFE";
        global.__NEERNETRA_CITIZENS__[citIdx].medical_distress = "NONE";
        global.__NEERNETRA_CITIZENS__[citIdx].sos_type = "SAFE CONFIRMATION";
      }
    }
  }

  // 2. Silence corresponding mobile siren dispatches
  if (global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
    global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.forEach((rec, key) => {
      if (
        (resetAll && key.startsWith("clp_")) ||
        (clusterId && key === clusterId)
      ) {
        rec.is_active = false;
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__!.set(key, rec);
      }
    });
  }

  // 3. Update in-memory state cleanly (fixed col_phone wildcard bug!)
  const state = getGlobalState();
  const affectedClusters: string[] = [];

  if (resetAll) {
    affectedClusters.push(...Object.keys(state.collapseClusters), "ALL_RESET");
    state.collapseClusters = {};
  } else if (clusterId && state.collapseClusters[clusterId]) {
    delete state.collapseClusters[clusterId];
    affectedClusters.push(clusterId);
  } else if (deviceUuid) {
    for (const [cid, cl] of Object.entries(state.collapseClusters)) {
      if (cl.reporting_devices.includes(deviceUuid)) {
        cl.reporting_devices = cl.reporting_devices.filter((d) => d !== deviceUuid);
        cl.reporting_devices_details = (cl.reporting_devices_details || []).filter(
          (d) => d.device_id !== deviceUuid
        );
        cl.trapped_headcount = cl.reporting_devices.length;
        const thr = computeCollapseThreshold(cl.total_active_phones || 3);
        if (cl.reporting_devices.length === 0) {
          cl.status = "RESOLVED_SAFE";
          cl.priority = "NORMAL";
          delete state.collapseClusters[cid];
        } else if (cl.reporting_devices.length < thr) {
          cl.status = "PENDING_QUORUM";
          cl.priority = "P2-HIGH";
          cl.is_confirmed = false;
        }
        affectedClusters.push(cid);
      }
    }
  }

  // 4. Persist cancellation / reset watermark to Supabase (awaited!)
  try {
    if (resetAll) {
      await supabase
        .from("sos_alerts")
        .update({ status: "RESOLVED_SAFE" })
        .eq("sos_type", "COLLAPSE");
    } else if (deviceUuid) {
      await supabase
        .from("sos_alerts")
        .update({ status: "RESOLVED_SAFE" })
        .eq("sos_type", "COLLAPSE")
        .eq("device_id", deviceUuid);
    }

    await supabase.from("sos_alerts").insert([
      {
        device_id: "ADMIN_SIREN_DISPATCH",
        lat: Number.isFinite(Number(body.lat)) ? Number(body.lat) : 0,
        lng: Number.isFinite(Number(body.lng)) ? Number(body.lng) : 0,
        sos_type: "CIVIL_DEFENSE_SIREN",
        status: "HALTED_SIREN",
        battery_level: 100,
        notes: JSON.stringify({
          zone_id: resetAll ? "collapse_sectors" : clusterId || deviceUuid || "collapse_sectors",
          action: resetAll ? "RESET_ALL" : "HALT",
          authorized_by: resetAll ? "Portal Reset" : "User SAFE Confirmation",
          halted_at: nowIso,
        }),
      },
    ]);
  } catch {}

  proxyToBackend<any>("/api/collapse/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      status: "CANCELLED",
      message: resetAll
        ? "All collapse clusters reset."
        : "Collapse alert updated safely.",
      affected_clusters: affectedClusters,
    },
    { headers: corsHeaders }
  );
}
