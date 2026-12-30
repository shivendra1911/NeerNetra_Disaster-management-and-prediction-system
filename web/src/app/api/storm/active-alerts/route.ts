import { NextResponse } from "next/server";
import { getGlobalState } from "@/lib/sentinelState";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  const state = getGlobalState();
  const alerts = state.stormAlerts || [];
  const nowMs = Date.now();
  const activeAlerts = alerts.filter(
    (a) => nowMs - new Date(a.timestamp).getTime() <= 30 * 60 * 1000
  );

  return NextResponse.json(
    {
      total_active_alerts: activeAlerts.length,
      alerts: activeAlerts,
    },
    { headers: corsHeaders }
  );
}
