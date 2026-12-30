import { NextResponse } from "next/server";
import { getGlobalState, proxyToBackend } from "@/lib/sentinelState";
import { resolveAreaName } from "@/lib/areaResolver";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  // 1. Try external FastAPI backend on port 8000
  const backendData = await proxyToBackend<any>("/api/collapse/active-clusters");
  if (backendData && Array.isArray(backendData.clusters)) {
    const enriched = backendData.clusters.map((c: any) => {
      const isConfirmed = c.status === "CONFIRMED_COLLAPSE" || (c.reporting_devices && c.reporting_devices.length >= 3);
      const count = c.trapped_headcount || (c.reporting_devices ? c.reporting_devices.length : 1);
      const area = c.area_name || resolveAreaName(c.centroid_lat, c.centroid_lng);
      return {
        ...c,
        area_name: area,
        is_confirmed: isConfirmed,
        disaster_type: "STRUCTURAL_COLLAPSE",
        disaster_title: isConfirmed
          ? "🚨 DISASTER CONFIRMED IN THIS AREA: 3+ PHONES DROPPED!"
          : `Analyzing Phone Shockwave (${count}/3 Phones Dropped)`,
        disaster_description: isConfirmed
          ? `In ${area}, 3+ phones dropped simultaneously (>3.5G kinetic shockwave + freefall), confirming a Structural Building Collapse. USAR rescue brigade is dispatched.`
          : `Kinetic shock registered from ${count} phone(s) in ${area}. Awaiting 3+ quorum.`,
        confirmation_evidence: `${count} phone(s) dropped within 100m impact radius`,
      };
    });
    return NextResponse.json({ ...backendData, clusters: enriched }, { headers: corsHeaders });
  }

  // 2. Return shared in-memory collapse clusters enriched with area names & dynamic quorum thresholds
  const state = getGlobalState();
  const clustersList = Object.values(state.collapseClusters).map((cl) => {
    const quorumCount = cl.reporting_devices.length;
    const totalPhones = Math.max(3, Number((cl as any).total_active_phones || quorumCount || 3));
    const quorumThreshold = Math.max(3, Number((cl as any).quorum_threshold || Math.ceil(totalPhones / 3)));
    const isConfirmed = cl.status === "CONFIRMED_COLLAPSE" || quorumCount >= quorumThreshold;
    const area = cl.area_name || resolveAreaName(cl.centroid_lat, cl.centroid_lng);
    return {
      ...cl,
      total_active_phones: totalPhones,
      quorum_threshold: quorumThreshold,
      area_name: area,
      is_confirmed: isConfirmed,
      disaster_type: "STRUCTURAL_COLLAPSE",
      disaster_title: isConfirmed
        ? `🚨 DISASTER CONFIRMED IN THIS AREA: ${quorumCount}/${totalPhones} PHONES DROPPED!`
        : `Analyzing Phone Shockwave (${quorumCount}/${quorumThreshold} Phones Dropped)`,
      disaster_description: isConfirmed
        ? `In ${area}, ${quorumCount} of ${totalPhones} active phones dropped simultaneously (>3.5G kinetic shockwave + freefall), confirming a Structural Building Collapse. USAR rescue brigade is dispatched.`
        : `Kinetic shock registered from ${quorumCount} phone(s) in ${area}. Awaiting ${quorumThreshold}-phone quorum.`,
      confirmation_evidence: `${quorumCount} phone(s) dropped within 100m impact radius (Peak shock: ${cl.max_peak_g.toFixed(1)}G)`,
    };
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
