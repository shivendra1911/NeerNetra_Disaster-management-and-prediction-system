import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { acceptVerifiedKeys } from "@/lib/devicePins";
import { isFirestoreConfigured } from "@/lib/firestoreStore";
import {
  canonicalDtnMessage,
  canonicalWitnessMessage,
  computeTriageScore,
  decryptSealedLocation,
  DtnSignedFields,
  pubFingerprint10,
  verifyWitnessClaim,
  WitnessClaimInput,
} from "@/lib/meshCrypto";
import {
  loadSurvivalLedger,
  PersistedSilentVictim,
  saveSurvivalLedger,
  SilenceCause,
} from "@/lib/survivalLedgerStore";
import { haversineMeters, isValidGps } from "@/lib/sentinelState";
import { resolveAreaName } from "@/lib/areaResolver";
import { checkRateLimit } from "@/lib/security";

export const dynamic = "force-dynamic";

const CLUSTER_RADIUS_M = 100;
const CLUSTER_WINDOW_MS = 15_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function solvePow12(spkiB64: string): string {
  for (let i = 0; i < 200_000; i++) {
    const c = i.toString(16);
    const dig = crypto.createHash("sha256").update(`${spkiB64}:${c}`).digest();
    if (dig[0] === 0 && (dig[1] & 0xf0) === 0) return c;
  }
  return "0";
}

function makePortalDemoClaims(lat: number, lng: number, count: number): WitnessClaimInput[] {
  const n = Math.max(2, Math.min(5, count || 3));
  const witnessKp = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const wSpki = witnessKp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const wPow = solvePow12(wSpki);
  const witnessId = `portal_wit_${Date.now().toString(36).slice(-5)}`;
  const nowSec = Math.floor(Date.now() / 1000);
  const offsets: Array<[number, number, number]> = [
    [0.00012, 0.00009, 68],
    [-0.00014, 0.00011, 54],
    [0.00008, -0.00013, 73],
    [-0.00011, -0.00009, 46],
    [0.00016, -0.00005, 62],
  ];

  const claims: WitnessClaimInput[] = [];
  for (let i = 0; i < n; i++) {
    const [dLa, dLn, bat] = offsets[i % offsets.length];
    const vKp = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const vSpki = vKp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const vPow = solvePow12(vSpki);
    const fp10 = pubFingerprint10(vSpki);
    const vid = `sim_silent_web_${i + 1}_${Date.now().toString(36).slice(-4)}`;
    const victimEntry: DtnSignedFields = {
      id: vid,
      pub: vSpki,
      pow: vPow,
      seq: 10 + i,
      ts: nowSec - 28,
      st: "SAFE",
      la: Number((lat + dLa).toFixed(5)),
      ln: Number((lng + dLn).toFixed(5)),
      bat,
      is_stale_gps: false,
    };
    const vMsg = canonicalDtnMessage(victimEntry, fp10);
    const vSigner = crypto.createSign("SHA256");
    vSigner.update(vMsg);
    vSigner.end();
    victimEntry.sig = vSigner.sign(vKp.privateKey).toString("base64");

    const claimBase: WitnessClaimInput = {
      witness_id: witnessId,
      witness_pub: wSpki,
      witness_pow: wPow,
      witness_sig: "",
      victim_entry: victimEntry,
      cause: "SILENT_CLUSTER",
      phi: 7.8 + i * 0.3,
      last_rssi_dbm: -63 - i * 2,
      rssi_slope: -0.2,
      last_bat: bat,
      shock_corroborated: true,
      detected_ts: nowSec,
    };
    const wMsg = canonicalWitnessMessage(claimBase);
    const wSigner = crypto.createSign("SHA256");
    wSigner.update(wMsg);
    wSigner.end();
    claimBase.witness_sig = wSigner.sign(witnessKp.privateKey).toString("base64");
    claims.push(claimBase);
  }
  return claims;
}

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function POST(req: NextRequest) {
  const clientIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const rl = checkRateLimit(`survival_${clientIp}`, 90, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many survival reports.", retry_after_sec: rl.retryAfterSec },
      { status: 429, headers: corsHeaders }
    );
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: corsHeaders });
  }

  const isPortalSimulate = body.simulate === true && !body.victim_entry;
  let claimsToProcess: Array<{ claim: WitnessClaimInput; simulated: boolean; victimName?: string }> = [];

  if (!isPortalSimulate && (body.simulated || /^sim_silent_/i.test(String(body.victim_entry?.id || "")))) {
    return NextResponse.json({ error: "Local drills only" }, { status: 400, headers: corsHeaders });
  }
  if (isPortalSimulate) {
    if (process.env.NODE_ENV !== "development" || isFirestoreConfigured()) {
      return NextResponse.json({ error: "Local drills only" }, { status: 403, headers: corsHeaders });
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!isValidGps(lat, lng)) {
      return NextResponse.json(
        { error: "Valid GPS coordinates (lat, lng) are required for simulation." },
        { status: 400, headers: corsHeaders }
      );
    }
    const generated = makePortalDemoClaims(lat, lng, Number(body.count) || 3);
    claimsToProcess = generated.map((c, idx) => ({
      claim: c,
      simulated: true,
      victimName: `Citizen [Sim ${idx + 1}]`,
    }));
  } else {
    claimsToProcess = [
      {
        claim: body as WitnessClaimInput,
        simulated: false,
        victimName: body.victim_entry?.nm ? String(body.victim_entry.nm) : undefined,
      },
    ];
  }

  const ledger = await loadSurvivalLedger(true).catch(() => null);
  if (!ledger) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
  const nowMs = Date.now();
  const accepted: PersistedSilentVictim[] = [];
  let lastReject: { status: number; reason: string; victim_sig_status?: string; witness_sig_status?: string } | null = null;

  for (const item of claimsToProcess) {
    const rawClaim = item.claim;
    if (!rawClaim || !rawClaim.victim_entry) {
      lastReject = { status: 400, reason: "missing_victim_entry" };
      continue;
    }

    // 1. Decrypt sealed non-SOS victim envelope FIRST before verifying ECDSA signature!
    const vRaw: any = { ...rawClaim.victim_entry };
    let sealedOrigin = false;
    let decryptedName = item.victimName || String(vRaw.nm || "");
    if (vRaw.epk && vRaw.iv && vRaw.ct) {
      const dec = decryptSealedLocation({ epk: vRaw.epk, iv: vRaw.iv, ct: vRaw.ct });
      if (!dec) {
        lastReject = { status: 403, reason: "sealed_decrypt_failed", victim_sig_status: "INVALID_SIG" };
        continue;
      }
      vRaw.la = dec.la;
      vRaw.ln = dec.ln;
      if (dec.acc) vRaw.acc = dec.acc;
      if (dec.nm && !decryptedName) decryptedName = dec.nm;
      sealedOrigin = true;
    }

    const claimForVerify: WitnessClaimInput = {
      ...rawClaim,
      victim_entry: vRaw,
    };

    // 2. Strict double-signature verification (victim ECDSA + witness ECDSA + TOFU + PoW)
    const ver = verifyWitnessClaim(claimForVerify, false);
    if (!ver.ok) {
      lastReject = {
        status: 403,
        reason: ver.reason || "invalid_signature",
        victim_sig_status: ver.victimSigStatus,
        witness_sig_status: ver.witnessSigStatus,
      };
      continue;
    }

    // 3. Reject invalid/zero GPS
    const la = Number(vRaw.la);
    const ln = Number(vRaw.ln);
    if (!isValidGps(la, ln)) {
      lastReject = { status: 400, reason: "invalid_gps_coordinates" };
      continue;
    }

    const rawDet = Number(claimForVerify.detected_ts);
    const detectedMs = rawDet > 10_000_000_000 ? rawDet : rawDet * 1000;
    const detIsSec = rawDet <= 10_000_000_000;
    const beforeReset = detIsSec
      ? detectedMs + 999 < ledger.reset_all_ms
      : detectedMs <= ledger.reset_all_ms;
    if (!Number.isSafeInteger(detectedMs) || detectedMs > nowMs + 120_000 || beforeReset ||
        nowMs - detectedMs > MAX_AGE_MS) {
      lastReject = { status: 400, reason: "expired_claim" };
      continue;
    }

    const vTsMs =
      (Number(vRaw.ts) > 10_000_000_000 ? Number(vRaw.ts) : Number(vRaw.ts) * 1000);
    if (!Number.isSafeInteger(vTsMs) || vTsMs > detectedMs + 120_000 || nowMs - vTsMs > MAX_AGE_MS) {
      lastReject = { status: 400, reason: "invalid_victim_time" };
      continue;
    }
    const victimId = String(vRaw.id).trim();
    if (!victimId || Object.hasOwn(Object.prototype, victimId)) {
      lastReject = { status: 400, reason: "invalid_id" };
      continue;
    }
    if (!item.simulated) {
      const pins = await acceptVerifiedKeys([[victimId, vRaw.pub], [rawClaim.witness_id, rawClaim.witness_pub!]]);
      if (pins === "retry") return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
      if (pins !== "ok") {
        lastReject = { status: 403, reason: "device_key_mismatch" };
        continue;
      }
    }
    const lastBat = Math.max(0, Math.min(100, Math.round(Number(claimForVerify.last_bat ?? vRaw.bat ?? 80))));
    const lastRssi = Number.isFinite(Number(claimForVerify.last_rssi_dbm)) ? Number(claimForVerify.last_rssi_dbm) : -70;
    const rssiSlope = Number.isFinite(Number(claimForVerify.rssi_slope)) ? Number(claimForVerify.rssi_slope) : 0;

    // 4. Deterministic server-side cause classification (prevents battery/walk-away false alarms!)
    let cause: SilenceCause = "SUSPECT_SILENT";
    if (lastBat > 0 && lastBat <= 8) {
      cause = "BATTERY_DEAD";
    } else if (rssiSlope <= -1.5 && lastRssi <= -88) {
      cause = "LEFT_RANGE";
    }

    const shock = Boolean(claimForVerify.shock_corroborated) && cause === "SUSPECT_SILENT";
    const previous = ledger.victims[victimId];
    if (previous && (detectedMs < previous.detected_ms || vTsMs < previous.victim_last_seen_ms ||
        detectedMs <= (previous.resolved_at_ms || 0) || vTsMs <= (previous.resolved_at_ms || 0) ||
        (previous.victim_seq === Number(vRaw.seq) && previous.witnesses.includes(rawClaim.witness_id.trim())))) {
      return NextResponse.json({ success: true, accepted_count: 0, duplicate: true }, { headers: corsHeaders });
    }
    const existing = previous && !previous.resolved_at_ms && (previous.resolution === "DISPATCHED" || detectedMs - previous.detected_ms <= CLUSTER_WINDOW_MS)
      ? previous : undefined;
    const witnesses = new Set<string>(existing?.witnesses || []);
    witnesses.add(String(claimForVerify.witness_id).trim());

    const areaName =
      existing?.area_name ||
      resolveAreaName(la, ln) ||
      `${la.toFixed(4)}, ${ln.toFixed(4)}`;

    const entry: PersistedSilentVictim = {
      victim_id: victimId,
      victim_name: decryptedName || `Citizen [${victimId.slice(-4)}]`,
      cause:
        cause === "BATTERY_DEAD" || cause === "LEFT_RANGE"
          ? cause
          : existing?.cause === "SILENT_CLUSTER"
          ? "SILENT_CLUSTER"
          : cause,
      lat: la,
      lng: ln,
      area_name: areaName,
      accuracy_radius_m: Number(vRaw.acc) || 20,
      last_bat: lastBat,
      last_rssi_dbm: lastRssi,
      rssi_slope: rssiSlope,
      phi: Number(claimForVerify.phi) || 6.0,
      victim_seq: Math.floor(Number(vRaw.seq) || 1),
      victim_last_seen_ms: vTsMs,
      detected_ms: detectedMs,
      shock_corroborated: shock || Boolean(existing?.shock_corroborated),
      confidence: "MEDIUM",
      victim_sig_status: ver.victimSigStatus,
      witness_sig_status: ver.witnessSigStatus,
      sealed_origin: sealedOrigin,
      witnesses: Array.from(witnesses),
      cluster_id: existing?.cluster_id,
      triage_score: 0,
      resolution: previous?.resolution === "DISPATCHED" ? "DISPATCHED" : "ACTIVE",
      resolved_by: previous?.resolution === "DISPATCHED" ? previous.resolved_by : undefined,
      simulated: item.simulated || Boolean(existing?.simulated),
    };

    if (entry.cause === "BATTERY_DEAD" || entry.cause === "LEFT_RANGE") {
      entry.confidence = "LOW";
    } else if (entry.cause === "SILENT_CLUSTER") {
      entry.confidence = entry.shock_corroborated ? "CRITICAL" : "HIGH";
    } else {
      entry.confidence = entry.shock_corroborated ? "HIGH" : "MEDIUM";
    }
    entry.triage_score = computeTriageScore({
      status: "SAFE",
      silenceCause: entry.cause,
      batteryPct: entry.last_bat,
      shockCorroborated: entry.shock_corroborated,
      capturedAtMs: entry.victim_last_seen_ms,
    });

    ledger.victims[victimId] = entry;
    accepted.push(entry);
  }

  if (accepted.length === 0 && lastReject) {
    return NextResponse.json(
      {
        success: false,
        error: lastReject.reason,
        victim_sig_status: lastReject.victim_sig_status,
        witness_sig_status: lastReject.witness_sig_status,
      },
      { status: lastReject.status, headers: corsHeaders }
    );
  }

  // 5. Spatial-temporal clustering (100m, 15s) across healthy active missing nodes
  const healthyActive = Object.values(ledger.victims).filter(
    (v) =>
      v &&
      v.resolution === "ACTIVE" &&
      v.last_bat > 15 &&
      v.cause !== "BATTERY_DEAD" &&
      v.cause !== "LEFT_RANGE"
  );
  const totalNearbyHint = Number(body.nearby_active_count) || 0;
  const clusterThreshold = totalNearbyHint > 6 ? Math.max(3, Math.ceil(totalNearbyHint / 3)) : 2;

  for (const v of healthyActive) {
    const group = healthyActive.filter(
      (o) =>
        v.simulated === o.simulated && Math.abs(v.detected_ms - o.detected_ms) <= CLUSTER_WINDOW_MS &&
        haversineMeters(v.lat, v.lng, o.lat, o.lng) <= CLUSTER_RADIUS_M
    );
    if (group.length >= clusterThreshold) {
      const avgLat = group.reduce((s, g) => s + g.lat, 0) / group.length;
      const avgLng = group.reduce((s, g) => s + g.lng, 0) / group.length;
      const cid =
        group.find((g) => g.cluster_id)?.cluster_id ||
        `scl_${avgLat.toFixed(3)}_${avgLng.toFixed(3)}_${Math.floor(Math.min(...group.map((g) => g.detected_ms)) / 60_000)}`;
      const anyShock = group.some((g) => g.shock_corroborated);
      for (const g of group) {
        g.cause = "SILENT_CLUSTER";
        g.cluster_id = cid;
        g.shock_corroborated = anyShock;
        g.confidence = anyShock ? "CRITICAL" : "HIGH";
        g.triage_score = computeTriageScore({
          status: "SAFE",
          silenceCause: "SILENT_CLUSTER",
          batteryPct: g.last_bat,
          shockCorroborated: anyShock,
          capturedAtMs: g.victim_last_seen_ms,
        });
      }
    }
  }

  const persistedOk = await saveSurvivalLedger(ledger);
  if (!persistedOk) return NextResponse.json({ success: false, error: "Ledger unavailable or changed, retry." }, { status: 503, headers: corsHeaders });
  return NextResponse.json(
    {
      success: true,
      accepted_count: accepted.length,
      persisted: persistedOk,
      victims: accepted.map((a) => ledger.victims[a.victim_id] || a),
    },
    { headers: corsHeaders }
  );
}
