import { NextRequest, NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { INDIA_FLOOD_ZONES } from "@/lib/constants";

export interface OfficialNotification {
  id: string;
  title: string;
  source?: string;
  organization: string;
  summary?: string;
  full_text?: string;
  body: string;
  source_type: "NATIONAL_CALAMITY" | "LOCAL_GOVT" | "LOCAL_NEWS";
  severity: "CRITICAL" | "WARNING" | "ADVISORY" | "INFO";
  ref_code: string;
  timestamp: string;
  contact_hotline?: string;
  action_advice?: string;
  verified: boolean;
}

export interface GovernmentGuidelinesResponse {
  total: number;
  last_updated: string;
  disaster_zone: string;
  active_emergency_level: string;
  guidelines: OfficialNotification[];
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const zoneId = url.searchParams.get("zone_id") || "chamoli_01";

  const zone =
    INDIA_FLOOD_ZONES.find((z) => z.id === zoneId) || INDIA_FLOOD_ZONES[0];

  const guidelines: OfficialNotification[] = [];

  // 1. Check Supabase cloud for real-time government directives issued from Admin Web Panel
  try {
    const supabasePromise = supabase
      .from("sos_alerts")
      .select("*")
      .eq("device_id", "GOVT_DIRECTIVE")
      .order("created_at", { ascending: false })
      .limit(10);
    const timeoutPromise = new Promise<{ data: null }>((resolve) =>
      setTimeout(() => resolve({ data: null }), 1200)
    );
    const { data: cloudDirectives } = (await Promise.race([
      supabasePromise,
      timeoutPromise,
    ])) as any;

    if (cloudDirectives && Array.isArray(cloudDirectives)) {
      for (const cd of cloudDirectives) {
        let parsedNotes: any = {};
        try {
          parsedNotes = cd.notes ? JSON.parse(cd.notes) : {};
        } catch {
          parsedNotes = { title: "Command Directive", action: cd.notes };
        }

        guidelines.push({
          id: cd.id || ("dir-cloud-" + Date.now()),
          title: parsedNotes.title || "EMERGENCY CIVIL DIRECTIVE",
          source: "NDRF / SDMA Disaster Management Cell",
          organization: "NDRF / SDMA Disaster Management Cell",
          summary:
            parsedNotes.action ||
            "Immediate precautionary actions ordered. Proceed uphill towards designated shelters.",
          full_text:
            parsedNotes.action ||
            "Immediate precautionary actions ordered. Proceed uphill towards designated shelters.",
          body:
            parsedNotes.action ||
            "Immediate precautionary actions ordered. Proceed uphill towards designated shelters.",
          source_type: "NATIONAL_CALAMITY",
          severity: parsedNotes.priority === "HIGH" ? "CRITICAL" : "WARNING",
          ref_code: "DIR-GOV-" + (cd.id ? String(cd.id).slice(0, 6).toUpperCase() : "LIVE"),
          timestamp: cd.created_at || new Date().toISOString(),
          contact_hotline: "1078 (NDRF Toll-Free)",
          action_advice: parsedNotes.action || "Evacuate uphill immediately.",
          verified: true,
        });
      }
    }
  } catch (err) {
    console.warn("[OfficialGuidelines API] Supabase fetch fallback:", err);
  }

  // 2. Add in-memory custom guidelines if created by admin
  const customGuide = (global as any).__NEERNETRA_CUSTOM_GUIDELINES__?.[zoneId];
  if (customGuide) {
    guidelines.push({
      id: "custom-guide-" + zoneId,
      title: "ACTIVE DIRECTIVE: " + customGuide.zone_name,
      source: "SDMA State Incident Command",
      organization: "SDMA State Incident Command",
      summary: customGuide.immediate_actions?.join("\n") || "High ground evacuation mandatory.",
      full_text: customGuide.immediate_actions?.join("\n") || "High ground evacuation mandatory.",
      body: customGuide.immediate_actions?.join("\n") || "High ground evacuation mandatory.",
      source_type: "LOCAL_GOVT",
      severity: "CRITICAL",
      ref_code: "SDMA-" + zoneId.toUpperCase(),
      timestamp: new Date().toISOString(),
      contact_hotline: "1070 (State Disaster Helpline)",
      action_advice: customGuide.high_ground_directives?.[0] || "Proceed along designated safe ridge path.",
      verified: true,
    });
  }

  // 3. Calm preparedness guidance (never claim fake active flooding when no official directive exists)
  guidelines.push({
    id: "prep-high-ground",
    title: "Flood Preparedness: Know Higher Ground",
    source: "NDMA Safety Guide",
    organization: "NDMA Safety Guide",
    summary: "Save the offline map area while connected so safe roads, shelters, and elevation remain available if mobile data stops.",
    full_text: "Save the offline map area while connected so safe roads, shelters, and elevation remain available if mobile data stops. During rising water, avoid underpasses and bridges near fast-moving drains.",
    body: "Save the offline map area while connected so safe roads, shelters, and elevation remain available if mobile data stops.",
    source_type: "LOCAL_GOVT",
    severity: "INFO",
    ref_code: "NDMA-PREP-01",
    timestamp: new Date().toISOString(),
    contact_hotline: "1078 (NDRF)",
    action_advice: "Keep your phone charged above 50% during heavy rain warnings.",
    verified: true,
  });

  guidelines.push({
    id: "prep-utilities",
    title: "Safety Tip: Water & Electricity",
    source: "SDMA Safety Guide",
    organization: "SDMA Safety Guide",
    summary: "Switch off main electrical breakers if water enters ground-floor rooms, and stay away from submerged poles or open manholes.",
    full_text: "Switch off main electrical breakers if water enters ground-floor rooms, and stay away from submerged poles or open manholes.",
    body: "Switch off main electrical breakers if water enters ground-floor rooms, and stay away from submerged poles or open manholes.",
    source_type: "LOCAL_GOVT",
    severity: "INFO",
    ref_code: "SDMA-TIP-02",
    timestamp: new Date().toISOString(),
    contact_hotline: "1070 (SDMA)",
    action_advice: "Never wade through moving water deeper than knee height.",
    verified: true,
  });

  const hasCritical = guidelines.some((g) => g.severity === "CRITICAL");
  const responsePayload: GovernmentGuidelinesResponse = {
    total: guidelines.length,
    last_updated: new Date().toISOString(),
    disaster_zone: zone.name,
    active_emergency_level: hasCritical ? "ALERT" : "STANDBY",
    guidelines,
  };

  return NextResponse.json(responsePayload, { headers: corsHeaders });
}
