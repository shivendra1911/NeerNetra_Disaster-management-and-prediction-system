import { NextRequest, NextResponse } from "next/server";
import { getGlobalState, proxyToBackend } from "@/lib/sentinelState";
import { supabase } from "@/lib/supabase";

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

  const clusterId = String(body.cluster_id || "").trim();
  if (!clusterId) {
    return NextResponse.json(
      { success: false, error: "cluster_id is required." },
      { status: 400, headers: corsHeaders }
    );
  }

  const state = getGlobalState();
  const nowIso = new Date().toISOString();
  const cl = state.collapseClusters[clusterId];
  if (cl) {
    cl.dispatched = true;
    cl.dispatched_at = nowIso;
  }

  // Persist USAR dispatch event to Supabase so it survives reloads/cold starts
  try {
    await supabase.from("sos_alerts").insert([
      {
        device_id: "ADMIN_USAR_DISPATCH",
        lat: cl?.centroid_lat || 0,
        lng: cl?.centroid_lng || 0,
        sos_type: "COLLAPSE_DISPATCH",
        status: "DISPATCHED",
        battery_level: 100,
        notes: JSON.stringify({
          cluster_id: clusterId,
          dispatched_at: nowIso,
        }),
      },
    ]);
  } catch {}

  proxyToBackend("/api/collapse/dispatch-usar", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {});

  return NextResponse.json(
    {
      success: true,
      cluster_id: clusterId,
      message: `USAR team dispatched to cluster ${clusterId}`,
      dispatched_at: nowIso,
    },
    { headers: corsHeaders }
  );
}
