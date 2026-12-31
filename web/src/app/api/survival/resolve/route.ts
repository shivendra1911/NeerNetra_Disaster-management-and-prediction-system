import { NextRequest, NextResponse } from "next/server";
import { loadSurvivalLedger, saveSurvivalLedger, VictimResolution } from "@/lib/survivalLedgerStore";

export const dynamic = "force-dynamic";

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
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: corsHeaders });
  }

  const action = String(body.action || "RESOLVED").toUpperCase();
  if (!["DISPATCH", "DISPATCHED", "RESCUED", "DISMISSED", "RECOVERED", "RESET_ALL"].includes(action)) {
    return NextResponse.json({ error: "Unknown resolution" }, { status: 400, headers: corsHeaders });
  }
  const victimId = body.victim_id ? String(body.victim_id).trim() : "";
  const clusterId = body.cluster_id ? String(body.cluster_id).trim() : "";
  const resolvedBy = String(body.resolved_by || "command_center").trim();
  const nowMs = Date.now();

  const ledger = await loadSurvivalLedger(true).catch(() => null);
  if (!ledger) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });

  if (action === "RESET_ALL") {
    ledger.victims = {};
    ledger.dispatches = {};
    ledger.reset_all_ms = nowMs;
    const ok = await saveSurvivalLedger(ledger);
    if (!ok) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
    return NextResponse.json({ success: true, reset: true, persisted: ok }, { headers: corsHeaders });
  }

  let updated = 0;
  if (action === "DISPATCH" || action === "DISPATCHED") {
    if (clusterId) {
      ledger.dispatches[clusterId] = new Date(nowMs).toISOString();
    }
    for (const v of Object.values(ledger.victims)) {
      if (
        (victimId && v.victim_id === victimId) ||
        (clusterId && (v.cluster_id === clusterId || `single_${v.victim_id}` === clusterId))
      ) {
        v.resolution = "DISPATCHED";
        v.resolved_by = resolvedBy;
        updated++;
      }
    }
  } else {
    const resState: VictimResolution =
      action === "RECOVERED"
        ? "RECOVERED"
        : action === "RESCUED"
        ? "RESCUED"
        : "DISMISSED";
    for (const v of Object.values(ledger.victims)) {
      if (
        (victimId && v.victim_id === victimId) ||
        (clusterId && (v.cluster_id === clusterId || `single_${v.victim_id}` === clusterId))
      ) {
        if (action === "RECOVERED" && body.observed_ms !== undefined &&
            (v.resolution !== "ACTIVE" || !Number.isFinite(body.observed_ms) ||
             body.observed_ms <= v.detected_ms || body.observed_ms > nowMs + 120_000)) continue;
        v.resolution = resState;
        v.resolved_at_ms = nowMs;
        v.resolved_by = resolvedBy;
        updated++;
      }
    }
  }

  const persisted = updated === 0 || await saveSurvivalLedger(ledger);
  if (!persisted) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
  return NextResponse.json(
    { success: true, action, updated_count: updated, persisted },
    { headers: corsHeaders }
  );
}
