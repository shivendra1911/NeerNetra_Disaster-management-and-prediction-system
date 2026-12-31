import { NextResponse } from "next/server";
import { loadSurvivalLedger, PersistedSilentVictim } from "@/lib/survivalLedgerStore";
import { computeTriageScore } from "@/lib/meshCrypto";

export const dynamic = "force-dynamic";

export interface SurvivalClusterSummary {
  cluster_id: string;
  area_name: string;
  lat: number;
  lng: number;
  cause: "SILENT_CLUSTER" | "SUSPECT_SILENT" | "BATTERY_DEAD" | "LEFT_RANGE";
  confidence: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  vanished_count: number;
  shock_corroborated: boolean;
  witness_count: number;
  triage_score: number;
  all_verified: boolean;
  sealed_count: number;
  simulated: boolean;
  dispatched_at?: string;
  detected_ms: number;
  victims: PersistedSilentVictim[];
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  const ledger = await loadSurvivalLedger(false).catch(() => null);
  if (!ledger) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const activeVictims = Object.values(ledger.victims || {}).filter(
    (v) =>
      v &&
      v.detected_ms >= cutoff &&
      v.detected_ms > (ledger.reset_all_ms || 0) &&
      (v.resolution === "ACTIVE" || v.resolution === "DISPATCHED")
  );

  // Refresh dynamic recency decay on triage_score
  for (const v of activeVictims) {
    v.triage_score = computeTriageScore({
      status: "SAFE",
      silenceCause: v.cause,
      batteryPct: v.last_bat,
      shockCorroborated: v.shock_corroborated,
      capturedAtMs: v.victim_last_seen_ms,
    });
  }

  const grouped = new Map<string, PersistedSilentVictim[]>();
  for (const v of activeVictims) {
    const key = v.cluster_id || `single_${v.victim_id}`;
    const arr = grouped.get(key) || [];
    arr.push(v);
    grouped.set(key, arr);
  }

  const clusters: SurvivalClusterSummary[] = Array.from(grouped.entries()).map(([cid, list]) => {
    const avgLat = list.reduce((s, v) => s + v.lat, 0) / list.length;
    const avgLng = list.reduce((s, v) => s + v.lng, 0) / list.length;
    const witnesses = new Set<string>();
    list.forEach((v) => (v.witnesses || []).forEach((w) => witnesses.add(w)));
    const hasCluster = list.some((v) => v.cause === "SILENT_CLUSTER");
    const hasSuspect = list.some((v) => v.cause === "SUSPECT_SILENT");
    const hasBatDead = list.some((v) => v.cause === "BATTERY_DEAD");
    const cause = hasCluster
      ? "SILENT_CLUSTER"
      : hasSuspect
      ? "SUSPECT_SILENT"
      : hasBatDead
      ? "BATTERY_DEAD"
      : "LEFT_RANGE";
    const anyShock = list.some((v) => v.shock_corroborated);
    const maxScore = Math.max(...list.map((v) => v.triage_score));
    const confidence =
      cause === "SILENT_CLUSTER" && anyShock
        ? "CRITICAL"
        : cause === "SILENT_CLUSTER" || anyShock
        ? "HIGH"
        : cause === "SUSPECT_SILENT"
        ? "MEDIUM"
        : "LOW";
    return {
      cluster_id: cid,
      area_name: list[0].area_name || `${avgLat.toFixed(4)}, ${avgLng.toFixed(4)}`,
      lat: Number(avgLat.toFixed(6)),
      lng: Number(avgLng.toFixed(6)),
      cause,
      confidence,
      vanished_count: list.length,
      shock_corroborated: anyShock,
      witness_count: witnesses.size,
      triage_score: maxScore,
      all_verified: list.every(
        (v) => v.victim_sig_status === "VERIFIED" && v.witness_sig_status === "VERIFIED"
      ),
      sealed_count: list.filter((v) => v.sealed_origin).length,
      simulated: list.some((v) => v.simulated),
      dispatched_at: ledger.dispatches[cid],
      detected_ms: Math.max(...list.map((v) => v.detected_ms)),
      victims: list.sort((a, b) => b.triage_score - a.triage_score),
    };
  });

  clusters.sort((a, b) => {
    if (b.triage_score !== a.triage_score) return b.triage_score - a.triage_score;
    return b.detected_ms - a.detected_ms;
  });

  return NextResponse.json(
    {
      success: true,
      cluster_count: clusters.filter((c) => c.cause === "SILENT_CLUSTER").length,
      suspect_count: activeVictims.filter((v) => v.cause === "SUSPECT_SILENT").length,
      battery_dead_count: activeVictims.filter((v) => v.cause === "BATTERY_DEAD").length,
      left_range_count: activeVictims.filter((v) => v.cause === "LEFT_RANGE").length,
      total_missing: activeVictims.filter(
        (v) => v.cause === "SILENT_CLUSTER" || v.cause === "SUSPECT_SILENT"
      ).length,
      clusters,
    },
    { headers: corsHeaders }
  );
}
