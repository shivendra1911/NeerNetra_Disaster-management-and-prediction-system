import { NextRequest, NextResponse } from "next/server";
import { loadFirestoreStateDoc, saveFirestoreStateDoc, isFirestoreConfigured } from "@/lib/firestoreStore";
import { verifyHazardVote, HazardVoteInput } from "@/lib/meshCrypto";
import { isValidGps } from "@/lib/sentinelState";
import { checkRateLimit } from "@/lib/security";
import { acceptVerifiedKeys } from "@/lib/devicePins";

export const dynamic = "force-dynamic";

const DOC_ID = "hazards";
const HAZARD_TTL_MS = 2 * 3_600_000;
const MERGE_RADIUS_M = 45;
const MAX_ZONES = 250;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export interface PortalHazardZone {
  id: string;
  lat: number;
  lng: number;
  radiusM: number;
  kind: "FLOOD";
  confirmIds: string[];
  clearIds: string[];
  confirmCount: number;
  clearCount: number;
  confirmed: boolean;
  createdAt: number;
  updatedAt: number;
  reporterName?: string;
}

interface HazardDocState {
  zones: PortalHazardZone[];
}

function haversineM(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  return 111195 * Math.hypot(aLat - bLat, (aLng - bLng) * Math.cos(((aLat + bLat) * rad) / 2));
}

function pruneZones(zones: PortalHazardZone[]): PortalHazardZone[] {
  const cutoff = Date.now() - HAZARD_TTL_MS;
  return (Array.isArray(zones) ? zones : []).filter(
    (z) => z && typeof z.id === "string" && Number.isFinite(z.lat) && Number.isFinite(z.lng) && z.updatedAt >= cutoff
  );
}

function sanitizePublic(zones: PortalHazardZone[]) {
  return zones.map((z) => ({
    id: z.id,
    lat: z.lat,
    lng: z.lng,
    radiusM: z.radiusM || 50,
    kind: z.kind || "FLOOD",
    confirmCount: z.confirmCount || z.confirmIds?.length || 1,
    clearCount: z.clearCount || z.clearIds?.length || 0,
    confirmed: Boolean(z.confirmed || (z.confirmIds?.length || 0) >= 2),
    createdAt: z.createdAt,
    updatedAt: z.updatedAt,
    reporterName: z.reporterName || "Citizen",
  }));
}

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  if (!isFirestoreConfigured()) {
    return NextResponse.json({ ok: true, zones: [], total: 0, storage: "unconfigured" }, { headers: corsHeaders });
  }
  const res = await loadFirestoreStateDoc<HazardDocState>(DOC_ID);
  if (res.error) {
    return NextResponse.json({ ok: false, error: res.error, zones: [] }, { status: 503, headers: corsHeaders });
  }
  const zones = pruneZones(res.data?.zones || []);
  zones.sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.updatedAt - a.updatedAt);
  return NextResponse.json(
    { ok: true, total: zones.length, confirmed_count: zones.filter((z) => z.confirmed).length, zones: sanitizePublic(zones) },
    { headers: corsHeaders }
  );
}

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "anon";
  const rl = checkRateLimit(`hz_${clientIp}`, 30, 60000);
  if (!rl.allowed) {
    return NextResponse.json({ ok: false, error: "rate_limited" }, { status: 429, headers: corsHeaders });
  }
  if (!isFirestoreConfigured()) {
    return NextResponse.json({ ok: false, error: "storage_unavailable" }, { status: 503, headers: corsHeaders });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400, headers: corsHeaders });
  }

  // Accepts either a single vote or an array of envelopes (as emitted by NeerNetraNativeMeshManager)
  const rawList: any[] = Array.isArray(body?.votes) ? body.votes : [body];
  if (!rawList.length || rawList.length > 25) {
    return NextResponse.json({ ok: false, error: "invalid_batch" }, { status: 400, headers: corsHeaders });
  }

  const parsedVotes: Array<{ vote: HazardVoteInput; name: string }> = [];
  for (const item of rawList) {
    // Support both flat vote JSON and native PKT_HAZARD_PIN envelope ({ s, sn, p: { hid, vote, lat, lng, r, ts, pub, pow, sig } })
    const env = item?.p ? item : null;
    const p = env ? env.p : item;
    const reporter_id = String(env?.s || item?.reporter_id || "").trim();
    const hid = String(p?.hid || "").trim();
    const voteType = String(p?.vote || "FLOOD").toUpperCase() === "CLEAR" ? "CLEAR" : "FLOOD";
    const lat = Number(p?.lat);
    const lng = Number(p?.lng);
    const r = Math.max(25, Math.min(120, Math.round(Number(p?.r) || 50)));
    const ts = Number(p?.ts);
    const nowSec = Math.floor(Date.now() / 1000);

    if (!reporter_id || !hid || !isValidGps(lat, lng) || !Number.isFinite(ts) || ts < nowSec - HAZARD_TTL_MS / 1000 || ts > nowSec + 120) {
      return NextResponse.json({ ok: false, error: "invalid_hazard_fields" }, { status: 400, headers: corsHeaders });
    }

    const vInput: HazardVoteInput = {
      reporter_id,
      hid,
      vote: voteType,
      lat,
      lng,
      r,
      ts,
      pub: String(p?.pub || ""),
      pow: String(p?.pow || ""),
      sig: String(p?.sig || ""),
    };
    const sigRes = verifyHazardVote(vInput, false);
    if (!sigRes.ok) {
      return NextResponse.json({ ok: false, error: `hazard_${sigRes.reason}` }, { status: 403, headers: corsHeaders });
    }
    const pinStatus = await acceptVerifiedKeys([[reporter_id, vInput.pub]]);
    if (pinStatus === "mismatch") {
      return NextResponse.json({ ok: false, error: "tofu_key_mismatch" }, { status: 403, headers: corsHeaders });
    }
    if (pinStatus === "retry") {
      return NextResponse.json({ ok: false, error: "pin_registry_busy" }, { status: 503, headers: corsHeaders });
    }
    const cleanName = String(env?.sn || item?.name || "Citizen")
      .replace(/^Citizen\s*\[|\]$/gi, "")
      .trim()
      .slice(0, 40) || "Citizen";
    parsedVotes.push({ vote: vInput, name: cleanName });
  }

  // Optimistic-locking merge loop (handles concurrent phone uploads cleanly)
  for (let attempt = 0; attempt < 3; attempt++) {
    const loaded = await loadFirestoreStateDoc<HazardDocState>(DOC_ID, true);
    if (loaded.error) {
      return NextResponse.json({ ok: false, error: loaded.error }, { status: 503, headers: corsHeaders });
    }
    const zones = pruneZones(loaded.data?.zones || []);

    for (const { vote, name } of parsedVotes) {
      const tsMs = vote.ts * 1000;
      let idx = zones.findIndex((z) => z.id === vote.hid);
      if (idx < 0 && vote.vote === "FLOOD") {
        idx = zones.findIndex((z) => haversineM(vote.lat, vote.lng, z.lat, z.lng) <= MERGE_RADIUS_M);
      }

      if (vote.vote === "CLEAR") {
        if (idx < 0) continue;
        const z = zones[idx];
        const clears = Array.from(new Set([...(z.clearIds || []), vote.reporter_id]));
        const confirms = (z.confirmIds || []).filter((id) => id.toLowerCase() !== vote.reporter_id.toLowerCase());
        if (clears.length >= 2 || confirms.length === 0) {
          zones.splice(idx, 1);
        } else {
          z.clearIds = clears;
          z.confirmIds = confirms;
          z.clearCount = clears.length;
          z.confirmCount = confirms.length;
          z.confirmed = confirms.length >= 2;
          z.updatedAt = Math.max(z.updatedAt, tsMs);
        }
        continue;
      }

      if (idx >= 0) {
        const z = zones[idx];
        const confirms = Array.from(new Set([...(z.confirmIds || []), vote.reporter_id]));
        const clears = (z.clearIds || []).filter((id) => id.toLowerCase() !== vote.reporter_id.toLowerCase());
        z.confirmIds = confirms;
        z.clearIds = clears;
        z.confirmCount = confirms.length;
        z.clearCount = clears.length;
        z.confirmed = confirms.length >= 2;
        z.updatedAt = Math.max(z.updatedAt, tsMs);
      } else {
        if (zones.length >= MAX_ZONES) {
          // Evict oldest unconfirmed zone first (never drop a confirmed flood zone silently!)
          let evictIdx = -1;
          let oldest = Infinity;
          for (let zi = 0; zi < zones.length; zi++) {
            const zc = zones[zi];
            if (!zc.confirmed && zc.updatedAt < oldest) {
              oldest = zc.updatedAt;
              evictIdx = zi;
            }
          }
          if (evictIdx < 0) {
            for (let zi = 0; zi < zones.length; zi++) {
              if (zones[zi].updatedAt < oldest) {
                oldest = zones[zi].updatedAt;
                evictIdx = zi;
              }
            }
          }
          if (evictIdx >= 0) zones.splice(evictIdx, 1);
        }
        zones.unshift({
          id: vote.hid,
          lat: vote.lat,
          lng: vote.lng,
          radiusM: vote.r,
          kind: "FLOOD",
          confirmIds: [vote.reporter_id],
          clearIds: [],
          confirmCount: 1,
          clearCount: 0,
          confirmed: false,
          createdAt: tsMs,
          updatedAt: tsMs,
          reporterName: name,
        });
      }
    }

    const saveRes = await saveFirestoreStateDoc(DOC_ID, { zones }, loaded.version);
    if (saveRes.ok) {
      return NextResponse.json(
        { ok: true, accepted: parsedVotes.length, total: zones.length, zones: sanitizePublic(zones) },
        { headers: corsHeaders }
      );
    }
    if (!String(saveRes.error || "").includes("409") && !String(saveRes.error || "").includes("412")) {
      return NextResponse.json({ ok: false, error: saveRes.error }, { status: 503, headers: corsHeaders });
    }
  }

  return NextResponse.json({ ok: false, error: "concurrent_conflict" }, { status: 409, headers: corsHeaders });
}
