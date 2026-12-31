import { NextRequest, NextResponse } from "next/server";
import { RegionalAlert } from "@/lib/types";
import { supabase } from "@/lib/supabase";
import { validateAdminAuth } from "@/lib/security";

declare global {
  var __NEERNETRA_ALERTS_HISTORY__: RegionalAlert[] | undefined;
}

if (!global.__NEERNETRA_ALERTS_HISTORY__) {
  global.__NEERNETRA_ALERTS_HISTORY__ = [];
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  const alerts = global.__NEERNETRA_ALERTS_HISTORY__ || [];
  return NextResponse.json(
    {
      status: "success",
      total_dispatched: alerts.length,
      alerts,
    },
    { headers: corsHeaders }
  );
}

export async function POST(req: NextRequest) {
  const authCheck = validateAdminAuth(req);
  if (!authCheck.authorized) {
    return NextResponse.json(
      { success: false, error: authCheck.reason || "Unauthorized alert broadcast action" },
      { status: 401, headers: corsHeaders }
    );
  }

  try {
    const body = await req.json();

    const newAlert: RegionalAlert = {
      alert_id: `alert-${Date.now()}`,
      zone_id: body.zone_id || "chamoli_01",
      severity: body.severity || "CRITICAL RED",
      title: body.title || "MANDATORY EVACUATION DISPATCH",
      message:
        body.message ||
        "Flash flood / surge approaching. Move to designated high ground immediately.",
      safe_havens: body.safe_havens || [
        "High-Ground Relief Shelter",
        "Elevated Community Sanctuary",
      ],
      trigger_acoustic_siren:
        body.trigger_acoustic_siren !== undefined
          ? Boolean(body.trigger_acoustic_siren)
          : true,
      dispatched_at: new Date().toISOString(),
      status: "QUEUED_CLOUD_DIRECTIVE",
      target_nodes_count: Array.isArray((global as any).__NEERNETRA_CITIZENS__)
        ? (global as any).__NEERNETRA_CITIZENS__.length
        : 0,
      delivery_rate_pct: 0,
    };

    global.__NEERNETRA_ALERTS_HISTORY__ = [newAlert, ...(global.__NEERNETRA_ALERTS_HISTORY__ || [])];

    // 1. Sync Directive to Firestore/Cloud for real-time mobile reception across cellular 4G/5G
    try {
      const directiveLat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : 0;
      const directiveLng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : 0;
      await supabase.from("sos_alerts").insert({
        device_id: "GOVT_DIRECTIVE",
        lat: directiveLat,
        lng: directiveLng,
        sos_type: "GOVT_DIRECTIVE",
        status: "ACTIVE",
        notes: JSON.stringify({
          id: newAlert.alert_id,
          title: newAlert.title,
          action: newAlert.message,
          priority: newAlert.severity.includes("RED") ? "HIGH" : "MEDIUM",
          category: "ZONE_BROADCAST",
          zone_id: newAlert.zone_id,
          safe_havens: newAlert.safe_havens,
          created_at: newAlert.dispatched_at,
        }),
      });
      console.log("[Broadcast API] Directive synced to Supabase Cloud!");
    } catch (cloudErr) {
      console.warn("[Broadcast API] Supabase directive insert fallback:", cloudErr);
    }

    // 2. If acoustic siren was enabled in the broadcast, dispatch to phones via Supabase & in-memory gateway
    if (newAlert.trigger_acoustic_siren) {
      const alertLat = body.lat || (newAlert.zone_id.includes("mathura") ? 27.6048 : 30.5573);
      const alertLng = body.lng || (newAlert.zone_id.includes("mathura") ? 77.5996 : 79.5642);

      // Register in local Next.js in-memory siren gateway for local Wi-Fi mobile listeners
      try {
        if (!global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__) {
          global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__ = new Map();
        }
        const sirenRecord = {
          zone_id: newAlert.zone_id,
          zone_name: newAlert.title,
          is_active: true,
          dispatched_at: newAlert.dispatched_at,
          authorized_by: "Regional Mobile Alert Command",
          target_devices_count: newAlert.target_nodes_count,
          cell_broadcast_channels: [
            "CB-4370 (Govt Emergency Civic Alarm)",
            "CB-919 (NDRF National Disaster Audio Alert)",
          ],
          mobile_audio_action: "FORCE_MAX_VOLUME_EMERGENCY_SIREN_AND_VIBRATION",
          vibration_pattern: [1000, 400, 1000, 400, 1500],
          emergency_message: newAlert.message,
        };
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set(newAlert.zone_id, sirenRecord);
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set("all_sectors", sirenRecord);
        global.__NEERNETRA_MOBILE_SIREN_DISPATCHES__.set("universal", sirenRecord);
        console.log("[Broadcast API] Registered in __NEERNETRA_MOBILE_SIREN_DISPATCHES__ for local APKs");
      } catch (memErr) {
        console.warn("[Broadcast API] In-memory siren record warning:", memErr);
      }

      // Sync to Firestore/Cloud for remote / cellular mobile APKs (skip hardcoded fallback coords!)
      try {
        await supabase.from("sos_alerts").insert({
          device_id: "ADMIN_SIREN_DISPATCH",
          lat: Number.isFinite(Number(body.lat)) ? Number(body.lat) : 0,
          lng: Number.isFinite(Number(body.lng)) ? Number(body.lng) : 0,
          sos_type: "CIVIL_DEFENSE_SIREN",
          status: "ACTIVE_SIREN",
          battery_level: 100,
          notes: JSON.stringify({
            zone_id: newAlert.zone_id,
            zone_name: newAlert.title,
            action: "BROADCAST_ALL",
            is_universal: true,
            authorized_by: "Zone Broadcast Command",
            message: newAlert.message,
            dispatched_at: newAlert.dispatched_at,
          }),
        });
        console.log("[Broadcast API] Emergency acoustic siren dispatched to Supabase Cloud!");
      } catch (sirenErr) {
        console.warn("[Broadcast API] Supabase siren insert fallback:", sirenErr);
      }

      // Forward to FastAPI backend only when explicitly configured (never poke 127.0.0.1 in serverless prod!)
      if (process.env.BACKEND_API_URL) {
        try {
          fetch(`${process.env.BACKEND_API_URL.replace(/\/+$/, "")}/api/alert/broadcast?zone_id=${encodeURIComponent(newAlert.zone_id)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
          }).catch(() => {});
        } catch {}
      }
    }

    return NextResponse.json(
      {
        success: true,
        message: "Regional Alert dispatched to citizen mobile edge nodes & Supabase Cloud",
        alert: newAlert,
      },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: "Failed to dispatch regional alert", details: err.message },
      { status: 400, headers: corsHeaders }
    );
  }
}
