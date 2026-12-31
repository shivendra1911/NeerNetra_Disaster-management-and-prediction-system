import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import os from "os";
import path from "path";
import { CitizenLocation } from "@/lib/types";
import { isGenuineDevice } from "@/lib/deviceFilter";
import { deviceRegistry } from "@/lib/devicePins";
import { supabase } from "@/lib/supabase";
import { isValidGps } from "@/lib/sentinelState";
import { isFirestoreConfigured, loadFirestoreStateDoc, saveFirestoreStateDoc } from "@/lib/firestoreStore";
import { computeTriageScore, decryptSealedLocation, verifyDtnSignature } from "@/lib/meshCrypto";
import { loadSurvivalLedger, saveSurvivalLedger } from "@/lib/survivalLedgerStore";

export const dynamic = "force-dynamic";

export interface DTNCacheRecord {
  device_uuid: string;
  name: string;
  lat: number;
  lng: number;
  accuracy_radius_m: number;
  captured_at_ms: number;
  captured_at_iso: string;
  synced_at_ms: number;
  synced_at_iso: string;
  seq: number;
  status: "SOS" | "SAFE" | "HELPING";
  sos_type: string;
  battery_pct: number;
  mesh_hops: number;
  relay_path: string[];
  relayed_via_gateway: string;
  relayed_by_gateways: string[];
  is_stale_gps: boolean;
  sig_status?: "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG";
  sealed?: boolean;
  grid?: string;
  silence_cause?: string;
  silent_witnesses?: number;
  triage_score?: number;
}

export interface GatewayUploadEvent {
  batch_id: string;
  gateway_device_id: string;
  gateway_name: string;
  uploaded_at_ms: number;
  uploaded_at_iso: string;
  accepted_count: number;
  sos_count: number;
  sample_ids: string[];
}

declare global {
  var __NEERNETRA_CITIZENS__: CitizenLocation[] | undefined;
  var __NEERNETRA_DTN_CACHE__: Map<string, any> | undefined;
  var __NEERNETRA_DTN_UPLOADS__: any[] | undefined;
  var __NEERNETRA_DTN_CLEAR_EPOCH_MS__: number | undefined;
  var __NEERNETRA_DTN_LOADED_DISK__: boolean | undefined;
}

if (!global.__NEERNETRA_CITIZENS__) {
  global.__NEERNETRA_CITIZENS__ = [];
}
if (!global.__NEERNETRA_DTN_CACHE__) {
  global.__NEERNETRA_DTN_CACHE__ = new Map<string, any>();
}
if (!global.__NEERNETRA_DTN_UPLOADS__) {
  global.__NEERNETRA_DTN_UPLOADS__ = [];
}
if (!global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__) {
  global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ = 0;
}

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_FUTURE_SKEW_MS = 600 * 1000; // +10 min Airplane-mode clock skew tolerance
const DISK_CACHE_FILE = path.join(os.tmpdir(), "neernetra_dtn_cache_v1.json");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function loadDiskCacheOnce() {
  if (global.__NEERNETRA_DTN_LOADED_DISK__) return;
  global.__NEERNETRA_DTN_LOADED_DISK__ = true;
  try {
    if (!fs.existsSync(DISK_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DISK_CACHE_FILE, "utf-8"));
    const cutoff = Date.now() - MAX_AGE_MS;
    const clearEpoch = Math.max(global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0, Number(raw?.clear_epoch_ms) || 0);
    global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ = clearEpoch;
    if (Array.isArray(raw?.entries)) {
      for (const rec of raw.entries) {
        if (
          rec?.device_uuid &&
          rec.captured_at_ms >= cutoff &&
          rec.captured_at_ms > clearEpoch &&
          isGenuineDevice(rec.device_uuid, rec.name)
        ) {
          global.__NEERNETRA_DTN_CACHE__!.set(rec.device_uuid, rec);
        }
      }
    }
    if (Array.isArray(raw?.uploads)) {
      global.__NEERNETRA_DTN_UPLOADS__ = raw.uploads.slice(0, 50);
    }
  } catch {}
}

function saveDiskCacheSafe() {
  try {
    const tmp = `${DISK_CACHE_FILE}.tmp`;
    const data = JSON.stringify({
      updated_at: Date.now(),
      clear_epoch_ms: global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0,
      entries: Array.from(global.__NEERNETRA_DTN_CACHE__?.values() || []),
      uploads: (global.__NEERNETRA_DTN_UPLOADS__ || []).slice(0, 50),
    });
    fs.writeFileSync(tmp, data, "utf-8");
    fs.renameSync(tmp, DISK_CACHE_FILE);
  } catch {}
}

function parseDtnNotes(notes?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!notes) return out;
  const parts = String(notes).split("|");
  if (parts[0]?.trim()) out.NAME = parts[0].trim();
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i].trim();
    const colon = seg.indexOf(":");
    if (colon > 0) {
      out[seg.slice(0, colon).trim().toUpperCase()] = seg.slice(colon + 1).trim();
    }
  }
  return out;
}

const legacyEnabled = () => !isFirestoreConfigured() && process.env.NEERNETRA_LEGACY_SUPABASE === "true";
const unavailable = () => NextResponse.json({ success: false, error: "Snapshot unavailable or changed. Retry." },
  { status: 503, headers: corsHeaders });
type DtnSnapshot = { entries: DTNCacheRecord[]; uploads: GatewayUploadEvent[]; clear_epoch_ms: number };

async function mergeSupabaseDtnRows(bypassCache = false): Promise<string | null> {
  // Fast 1-read Firestore state doc path (immune to sos_alerts query fan-out / 429 bursts!)
  if (isFirestoreConfigured()) {
    const stateRes = await loadFirestoreStateDoc<{
      entries?: DTNCacheRecord[];
      uploads?: GatewayUploadEvent[];
      clear_epoch_ms?: number;
    }>("dtn_cache", bypassCache);
    if (stateRes.data) {
      const store = global.__NEERNETRA_DTN_CACHE__! as Map<string, DTNCacheRecord>;
      const remoteClearEpoch = Number(stateRes.data.clear_epoch_ms) || 0;
      if (remoteClearEpoch > (global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0)) {
        global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ = remoteClearEpoch;
        // Purge anything captured at or before the clear watermark
        for (const [key, rec] of Array.from(store.entries())) {
          if (!rec || rec.captured_at_ms <= remoteClearEpoch) store.delete(key);
        }
        if (global.__NEERNETRA_CITIZENS__) {
          global.__NEERNETRA_CITIZENS__ = global.__NEERNETRA_CITIZENS__.filter(
            (c) => !c.is_cached_dtn || ((Date.parse(String(c.captured_at_iso || "")) || 0) > remoteClearEpoch)
          );
        }
      }
      const clearEpoch = global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0;
      if (Array.isArray(stateRes.data.entries)) {
        for (const rec of stateRes.data.entries) {
          if (
            !rec?.device_uuid ||
            rec.captured_at_ms <= clearEpoch ||
            !isValidGps(rec.lat, rec.lng) ||
            !isGenuineDevice(rec.device_uuid, rec.name)
          ) {
            continue;
          }
          const existing = store.get(rec.device_uuid);
          if (!existing || rec.seq > existing.seq || (rec.seq === existing.seq && rec.status === "SOS" && existing.status !== "SOS")) {
            if (existing?.status === "SOS" && rec.status !== "SOS" && !String(rec.sos_type || "").toUpperCase().includes("SAFE_CONFIRM")) {
              store.set(rec.device_uuid, { ...rec, status: "SOS", sos_type: existing.sos_type });
            } else {
              store.set(rec.device_uuid, rec);
            }
          }
        }
      }
      if (Array.isArray(stateRes.data.uploads)) {
        const filteredUploads = stateRes.data.uploads.filter((u) => (Number(u?.uploaded_at_ms) || 0) > clearEpoch);
        global.__NEERNETRA_DTN_UPLOADS__ = filteredUploads.slice(0, 20);
      }
      return null;
    }
    if (stateRes.error) {
      return stateRes.error;
    }
  }

  if (!legacyEnabled()) return null;
  // Fallback: read compact sos_alerts history (single bounded query)
  try {
    const cutoffIso = new Date(Date.now() - MAX_AGE_MS).toISOString();
    const clearQuery = supabase
      .from("sos_alerts")
      .select("created_at")
      .eq("sos_type", "DTN_CACHE_CLEAR")
      .gte("created_at", cutoffIso)
      .order("created_at", { ascending: false })
      .limit(1);
    const dataQuery = supabase
      .from("sos_alerts")
      .select("device_id,lat,lng,status,sos_type,battery_level,notes,created_at")
      .in("sos_type", ["DTN_CACHED_SOS", "DTN_CACHED_LOCATION"])
      .gte("created_at", cutoffIso)
      .order("created_at", { ascending: false })
      .limit(40);

    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), 6500)
    );
    const [clearRes, dataRes] = (await Promise.race([
      Promise.all([clearQuery, dataQuery]),
      timeoutPromise.then(() => [{ data: null, error: { message: "timeout" } }, { data: null, error: { message: "timeout" } }]),
    ])) as any;

    if (dataRes?.error) {
      console.error("[DTN sync-cache] query error:", dataRes.error.message);
      return String(dataRes.error.message);
    }
    const clearedAtMs =
      Array.isArray(clearRes?.data) && clearRes.data[0]?.created_at
        ? Date.parse(clearRes.data[0].created_at) || 0
        : 0;
    const data = dataRes?.data;
    if (!Array.isArray(data)) return "non_array_response";

    const store = global.__NEERNETRA_DTN_CACHE__! as Map<string, DTNCacheRecord>;
    const derivedUploads = new Map<string, GatewayUploadEvent>();
    for (const row of data) {
      const rowMs = Date.parse(row.created_at) || 0;
      if (clearedAtMs > 0 && rowMs <= clearedAtMs) continue;
      if (!isValidGps(row.lat, row.lng)) continue;

      const id = String(row.device_id || "").trim();
      const meta = parseDtnNotes(row.notes);
      const name = meta.NAME || `Citizen [${id.slice(-4)}]`;
      if (!id || !isGenuineDevice(id, name)) continue;
      const seq = Math.max(1, parseInt(meta.DTN_SEQ || meta.SEQ || "1", 10) || 1);
      const capMs = meta.CAPTURED ? Date.parse(meta.CAPTURED) : rowMs;
      const syncMs = rowMs || Date.now();
      const pathArr = meta.PATH ? meta.PATH.split("->").filter(Boolean) : [id.slice(-4)];
      const gw = meta.GW || "cloud_gateway";
      const hops = Math.max(0, parseInt(meta.HOPS || String(Math.max(0, pathArr.length - 1)), 10) || 0);
      const acc = Math.max(1, parseFloat(meta.ACC || "25") || 25);
      const status: "SOS" | "SAFE" | "HELPING" =
        String(row.status || "").toUpperCase() === "SOS" || row.sos_type === "DTN_CACHED_SOS"
          ? "SOS"
          : String(row.status || "").toUpperCase() === "HELPING"
          ? "HELPING"
          : "SAFE";

      // Derive gateway upload batches across cold starts
      const batchBucket = Math.floor(syncMs / 10_000);
      const derivedKey = `gw_${gw.slice(-6)}_${batchBucket}`;
      const existingBatch = derivedUploads.get(derivedKey);
      if (!existingBatch) {
        derivedUploads.set(derivedKey, {
          batch_id: derivedKey,
          gateway_device_id: gw,
          gateway_name: `GW [${gw.slice(-4)}]`,
          uploaded_at_ms: syncMs,
          uploaded_at_iso: new Date(syncMs).toISOString(),
          accepted_count: 1,
          sos_count: status === "SOS" ? 1 : 0,
          sample_ids: [id],
        });
      } else {
        if (!existingBatch.sample_ids.includes(id)) {
          existingBatch.accepted_count += 1;
          if (status === "SOS") existingBatch.sos_count += 1;
          if (existingBatch.sample_ids.length < 6) existingBatch.sample_ids.push(id);
        }
      }

      const existing = store.get(id);
      if (existing) {
        const gws = new Set(existing.relayed_by_gateways || []);
        gws.add(gw);
        existing.relayed_by_gateways = Array.from(gws);
        // Never let a newer non-SOS background snapshot downgrade an active SOS unless explicitly cleared
        if (existing.seq > seq) continue;
        if (existing.seq === seq && !(status === "SOS" && existing.status !== "SOS")) continue;
        if (existing.status === "SOS" && status !== "SOS" && !String(meta.REASON || "").includes("SAFE_CONFIRM")) {
          // Keep SOS sticky while updating newer location/timestamp/hops
          store.set(id, {
            ...existing,
            lat: Number(row.lat),
            lng: Number(row.lng),
            accuracy_radius_m: acc,
            captured_at_ms: Number.isFinite(capMs) ? capMs : syncMs,
            captured_at_iso: new Date(Number.isFinite(capMs) ? capMs : syncMs).toISOString(),
            synced_at_ms: syncMs,
            synced_at_iso: new Date(syncMs).toISOString(),
            seq,
            battery_pct: Number(row.battery_level) || existing.battery_pct,
            mesh_hops: hops,
            relay_path: pathArr,
            relayed_via_gateway: gw,
            relayed_by_gateways: existing.relayed_by_gateways,
            is_stale_gps: meta.STALE === "1",
          });
          continue;
        }
      }

      store.set(id, {
        device_uuid: id,
        name,
        lat: Number(row.lat),
        lng: Number(row.lng),
        accuracy_radius_m: acc,
        captured_at_ms: Number.isFinite(capMs) ? capMs : syncMs,
        captured_at_iso: new Date(Number.isFinite(capMs) ? capMs : syncMs).toISOString(),
        synced_at_ms: syncMs,
        synced_at_iso: new Date(syncMs).toISOString(),
        seq,
        status,
        sos_type: meta.REASON || String(row.sos_type || "DTN_CACHED_LOCATION"),
        battery_pct: Number(row.battery_level) || parseInt(meta.BAT || "80", 10) || 80,
        mesh_hops: hops,
        relay_path: pathArr,
        relayed_via_gateway: gw,
        relayed_by_gateways: existing?.relayed_by_gateways || [gw],
        is_stale_gps: meta.STALE === "1",
      });
    }

    if ((!global.__NEERNETRA_DTN_UPLOADS__ || global.__NEERNETRA_DTN_UPLOADS__.length === 0) && derivedUploads.size > 0) {
      global.__NEERNETRA_DTN_UPLOADS__ = Array.from(derivedUploads.values())
        .sort((a, b) => b.uploaded_at_ms - a.uploaded_at_ms)
        .slice(0, 20);
    }
    return null;
  } catch (e: any) {
    return String(e?.message || "merge_error");
  }
}

function pruneDtnStore() {
  const store = global.__NEERNETRA_DTN_CACHE__;
  if (!store) return;
  const cutoff = Date.now() - MAX_AGE_MS;
  const clearEpoch = global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0;
  for (const [key, rec] of Array.from(store.entries())) {
    if (!rec || rec.captured_at_ms < cutoff || rec.captured_at_ms <= clearEpoch || !isGenuineDevice(rec.device_uuid, rec.name)) {
      store.delete(key);
    }
  }
}

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET() {
  loadDiskCacheOnce();
  const cloudErr = await mergeSupabaseDtnRows();
  pruneDtnStore();

  // Enrich with active Gone-Silent status (from cached survival ledger; 0 extra reads when warm)
  const ledger = await loadSurvivalLedger(false).catch(() => null);
  const entries = Array.from(global.__NEERNETRA_DTN_CACHE__?.values() || []).map((rec: DTNCacheRecord) => {
    const sv = ledger?.victims?.[rec.device_uuid];
    const activeSilence = sv && (sv.resolution === "ACTIVE" || sv.resolution === "DISPATCHED") ? sv : null;
    const silenceCause = activeSilence?.cause || rec.silence_cause;
    const triageScore = computeTriageScore({
      status: rec.status,
      silenceCause,
      batteryPct: rec.battery_pct,
      shockCorroborated: Boolean(activeSilence?.shock_corroborated),
      capturedAtMs: rec.captured_at_ms,
    });
    return {
      ...rec,
      sig_status: rec.sig_status || "LEGACY_UNSIGNED",
      silence_cause: silenceCause,
      silent_witnesses: activeSilence?.witnesses?.length || rec.silent_witnesses || 0,
      triage_score: triageScore,
    };
  }).sort((a, b) => {
    const diff = (b.triage_score || 0) - (a.triage_score || 0);
    if (diff !== 0) return diff;
    return b.captured_at_ms - a.captured_at_ms;
  });

  const recentUploads = (global.__NEERNETRA_DTN_UPLOADS__ || []).slice(0, 20);
  const sosCount = entries.filter((e) => e.status === "SOS").length;

  return NextResponse.json(
    {
      success: true,
      total_cached: entries.length,
      sos_count: sosCount,
      clear_epoch_ms: global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ || 0,
      entries,
      recent_uploads: recentUploads,
      ...(cloudErr ? { cloud_error: cloudErr } : {}),
    },
    { headers: corsHeaders }
  );
}

// A phone or unauthenticated browser cannot erase a shared emergency ledger.
export async function DELETE(){
  return NextResponse.json({error:'Remote cache deletion is disabled. Reports expire automatically.'},{status:405});
}

export async function POST(req: NextRequest) {
  try {
    loadDiskCacheOnce();
    const cloud = isFirestoreConfigured();
    // Ephemeral serverless memory cannot acknowledge durable delivery.
    if ((process.env.VERCEL === "1" || process.env.NODE_ENV==="production") && !cloud) return unavailable();
    const read = cloud ? await loadFirestoreStateDoc<DtnSnapshot>("dtn_cache", true) : null;
    if (read && (read.error || read.version === undefined || (read.data && !Array.isArray(read.data.entries)))) return unavailable();
    if (legacyEnabled()) await mergeSupabaseDtnRows(true);
    const body = await req.json();
    const gatewayId = String(body.gateway_device_id || "").trim() || "unknown_gateway";
    const gatewayName = String(body.gateway_name || `Gateway [${gatewayId.slice(-4)}]`).trim();
    const batchId = String(body.batch_id || `batch_${Date.now()}_${gatewayId.slice(-4)}`).trim();
    const rawEntries = Array.isArray(body.entries) ? body.entries.slice(0, 1500) : [];
    const nowMs = Date.now();
    const syncedAtIso = new Date(nowMs).toISOString();
    const clearEpochMs = (cloud ? read?.data?.clear_epoch_ms : global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__) || 0;
    pruneDtnStore();
    // Stage locally. Publish only after a conditional write succeeds.
    const base = global.__NEERNETRA_DTN_CACHE__;
    const store = new Map<string, DTNCacheRecord>();
    const rows: DTNCacheRecord[] = cloud ? read?.data?.entries || [] : Array.from(base!.values());
    for (const row of rows) {
      if (row.captured_at_ms > clearEpochMs && row.captured_at_ms >= nowMs - MAX_AGE_MS)
        store.set(row.device_uuid, { ...row });
    }
    const uploads: GatewayUploadEvent[] = [...(cloud ? read?.data?.uploads || [] : global.__NEERNETRA_DTN_UPLOADS__ || [])];
    const citizensToPublish: CitizenLocation[] = [];
    let registry: Awaited<ReturnType<typeof deviceRegistry>> = null;
    const checkins = new Map<string, number>();
    const acceptedAcks: Array<{ id: string; seq: number }> = [];
    const rejected: Array<{ id: string; reason: string }> = [];
    const updatedRecords: DTNCacheRecord[] = [];
    let batchSosCount = 0;

    for (const raw of rawEntries) {
      if (!raw || typeof raw !== "object") continue;
      const id = String(raw.id || raw.device_uuid || "").trim();
      const name = String(raw.nm || raw.name || `Citizen [${id.slice(-4)}]`).trim();

      if (!id || !isGenuineDevice(id, name)) {
        rejected.push({ id: id || "empty", reason: "invalid_or_mock_device" });
        continue;
      }

      let la = Number(raw.la ?? raw.lat);
      let ln = Number(raw.ln ?? raw.lng);
      let acc = Math.max(1, Number(raw.acc ?? raw.accuracy_radius_m ?? 25));
      let effectiveName = name;
      let isSealed = false;

      // Decrypt sealed non-SOS location envelope FIRST before running ECDSA signature verification!
      if (raw.epk && raw.iv && raw.ct) {
        const dec = decryptSealedLocation({ epk: raw.epk, iv: raw.iv, ct: raw.ct });
        if (!dec) {
          rejected.push({ id, reason: "INVALID_SIG_sealed_decrypt_failed" });
          continue;
        }
        la = dec.la;
        ln = dec.ln;
        if (dec.acc) acc = Math.max(1, Number(dec.acc));
        if (dec.nm && !String(raw.nm || raw.name || "").trim()) effectiveName = dec.nm;
        isSealed = true;
      }

      if (Number.isNaN(la) || Number.isNaN(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) {
        rejected.push({ id, reason: "invalid_coordinates" });
        continue;
      }

      const rawTs = Number(raw.ts ?? 0);
      if (!Number.isFinite(rawTs) || rawTs <= 0) {
        rejected.push({ id, reason: "missing_timestamp" });
        continue;
      }
      const capturedMs = rawTs > 10_000_000_000 ? rawTs : rawTs * 1000;
      if (capturedMs > nowMs + MAX_FUTURE_SKEW_MS) {
        rejected.push({ id, reason: "future_timestamp" });
        continue;
      }
      if (capturedMs < nowMs - MAX_AGE_MS) {
        rejected.push({ id, reason: "expired_older_than_24h" });
        continue;
      }
      if (clearEpochMs > 0 && capturedMs <= clearEpochMs) {
        rejected.push({ id, reason: "cleared_before_epoch" });
        continue;
      }

      const seq = Math.max(1, Math.floor(Number(raw.seq) || 1));
      const bat = Math.max(0, Math.min(100, Math.round(Number(raw.bat ?? raw.battery_pct ?? 80))));
      const stRaw = String(raw.st || raw.status || "SAFE").toUpperCase();
      const status: "SOS" | "SAFE" | "HELPING" =
        stRaw === "SOS" ? "SOS" : stRaw === "HELPING" ? "HELPING" : "SAFE";
      const sosType = String(
        raw.sos || raw.sos_type || (status === "SOS" ? "DTN_CACHED_SOS" : "DTN_CACHED_LOCATION")
      ).trim();
      const hops = Math.max(0, Math.floor(Number(raw.hop ?? raw.mesh_hops ?? 0)));
      const rawPath = Array.isArray(raw.path) ? raw.path.map((p: any) => String(p).trim()).filter(Boolean) : [];
      const isStaleGps = Boolean(raw.is_stale_gps);

      // Zero-Trust ECDSA P-256 + TOFU + PoW Verification (legacy unsigned allowed for older APKs)
      const sigCheck = verifyDtnSignature({
        id,
        pub: raw.pub,
        sig: raw.sig,
        pow: raw.pow,
        seq,
        ts: Math.floor(capturedMs / 1000),
        st: status,
        la,
        ln,
        bat,
        is_stale_gps: isStaleGps,
      }, false);
      if (sigCheck.status === "INVALID_SIG") {
        rejected.push({ id, reason: `INVALID_SIG:${sigCheck.reason || "bad_sig"}` });
        continue;
      }

      const existing = store.get(id);
      if (sigCheck.status === "VERIFIED") {
        registry ??= await deviceRegistry();
        if (!registry) return unavailable();
        if (!registry.accept(id, raw.pub)) {
          rejected.push({ id, reason: "device_key_mismatch" });
          continue;
        }
      } else if (existing?.sig_status === "VERIFIED") {
        rejected.push({ id, reason: "verified_record_required" });
        continue;
      }
      const gwList = new Set<string>(existing?.relayed_by_gateways || []);
      gwList.add(gatewayId);

      const isDuplicateOrOlder =
        existing &&
        (seq < existing.seq ||
          (seq === existing.seq && capturedMs < existing.captured_at_ms) ||
          (seq === existing.seq && capturedMs === existing.captured_at_ms && !(status === "SOS" && existing.status !== "SOS")));

      if (isDuplicateOrOlder && existing && !(existing.sig_status!=="VERIFIED"&&sigCheck.status==="VERIFIED")) {
        if (sigCheck.status === "VERIFIED" && existing.sig_status === "VERIFIED" &&
            existing.seq === seq && existing.captured_at_ms === capturedMs &&
            existing.status !== "SOS" && status === existing.status) checkins.set(id, capturedMs);
        existing.relayed_by_gateways = Array.from(gwList);
        store.set(id, existing);
        acceptedAcks.push({ id, seq });
        continue;
      }

      let finalLat = la;
      let finalLng = ln;
      let finalAcc = acc;
      let finalStale = isStaleGps;
      const incomingHasGps = isValidGps(la, ln);
      const existingHasGps = existing && isValidGps(existing.lat, existing.lng);
      if (!incomingHasGps && !existingHasGps) {
        rejected.push({ id, reason: "missing_gps_coordinates" });
        continue;
      }
      if (existingHasGps && existing && (!incomingHasGps || (acc > 250 && existing.accuracy_radius_m <= 250))) {
        finalLat = existing.lat;
        finalLng = existing.lng;
        finalAcc = existing.accuracy_radius_m;
        finalStale = true;
      }

      // Preserve sticky SOS status if a background non-SOS refresh arrives with a higher seq
      const keepStickySos =
        Boolean(existing && existing.status === "SOS" && status !== "SOS" && (sigCheck.status!=="VERIFIED" || !sosType.toUpperCase().includes("SAFE_CONFIRM")));
      const finalStatus: "SOS" | "SAFE" | "HELPING" = keepStickySos ? "SOS" : status;
      const finalSosType = keepStickySos && existing ? existing.sos_type : sosType;

      const rec: DTNCacheRecord = {
        device_uuid: id,
        name: effectiveName,
        lat: finalLat,
        lng: finalLng,
        accuracy_radius_m: finalAcc,
        captured_at_ms: capturedMs,
        captured_at_iso: new Date(capturedMs).toISOString(),
        synced_at_ms: nowMs,
        synced_at_iso: syncedAtIso,
        seq,
        status: finalStatus,
        sos_type: finalSosType,
        battery_pct: bat,
        mesh_hops: hops,
        relay_path: rawPath.length > 0 ? rawPath : [id.slice(-4)],
        relayed_via_gateway: gatewayId,
        relayed_by_gateways: Array.from(gwList),
        is_stale_gps: finalStale,
        sig_status: sigCheck.status,
        sealed: isSealed,
        grid: raw.grid ? String(raw.grid) : undefined,
        triage_score: computeTriageScore({
          status: finalStatus,
          batteryPct: bat,
          capturedAtMs: capturedMs,
        }),
      };
      if (sigCheck.status === "VERIFIED" && finalStatus !== "SOS") checkins.set(id, capturedMs);
      else checkins.delete(id);
      store.set(id, rec);
      updatedRecords.push(rec);
      acceptedAcks.push({ id, seq });
      if (finalStatus === "SOS") batchSosCount++;

      const minsAgo = Math.max(0, Math.round((nowMs - capturedMs) / 60000));
      const citizenObj: CitizenLocation = {
        id: `cit-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`,
        device_uuid: id,
        name,
        phone: "",
        lat: finalLat,
        lng: finalLng,
        is_live: minsAgo < 3,
        last_seen_minutes_ago: minsAgo,
        accuracy_radius_m: finalAcc,
        drift_radius_m: finalStale ? Math.max(30, finalAcc) : 0,
        battery_pct: bat,
        status: finalStatus,
        sos_type: finalStatus === "SOS" ? `DTN_CACHED_SOS (${finalSosType})` : "DTN_CACHED_LOCATION",
        mesh_hops: hops,
        mesh_relay_chain: [...rec.relay_path, `GW:${gatewayId.slice(-4)}`],
        medical_distress: finalStatus === "SOS" ? "WATER_RISING" : "NONE",
        is_cached_dtn: true,
        relayed_via_gateway: gatewayId,
        relayed_by_gateways: rec.relayed_by_gateways,
        relay_path: rec.relay_path,
        captured_at_iso: rec.captured_at_iso,
        synced_at_iso: rec.synced_at_iso,
        seq,
        is_stale_gps: finalStale,
      };

      citizensToPublish.push(citizenObj);
    }

    if (registry && !(await registry.save())) return unavailable();
    if (!cloud && base !== global.__NEERNETRA_DTN_CACHE__) return unavailable();
    if (acceptedAcks.length > 0) {
      const event: GatewayUploadEvent = {
        batch_id: batchId,
        gateway_device_id: gatewayId,
        gateway_name: gatewayName,
        uploaded_at_ms: nowMs,
        uploaded_at_iso: syncedAtIso,
        accepted_count: acceptedAcks.length,
        sos_count: batchSosCount,
        sample_ids: acceptedAcks.slice(0, 6).map((a) => a.id),
      };
      if (!uploads.some((u) => u.batch_id === batchId)) {
        uploads.unshift(event);
        if (uploads.length > 50) uploads.length = 50;
      }
    }

    // Also persist citizenObj with finalStatus/finalSosType (fixes sticky SOS mismatch in global citizens list!)
    // Persist 1-doc Firestore snapshot ONLY when entries actually changed (1 write, zero wasted quota!)
    let supabasePersisted = 0;
    let supabaseError: string | null = null;
    if (updatedRecords.length > 0 && isFirestoreConfigured()) {
      const snap = await saveFirestoreStateDoc("dtn_cache", {
        entries: Array.from(store.values()),
        uploads: uploads.slice(0, 20),
        clear_epoch_ms: clearEpochMs,
      }, read!.version);
      if (snap.ok) {
        supabasePersisted = updatedRecords.length;
      } else {
        return unavailable();
      }
    }
    if (updatedRecords.length) {
      global.__NEERNETRA_DTN_CACHE__ = store;
      global.__NEERNETRA_DTN_UPLOADS__ = uploads;
      global.__NEERNETRA_DTN_CLEAR_EPOCH_MS__ = clearEpochMs;
      const citizens = global.__NEERNETRA_CITIZENS__!;
      for (const citizen of citizensToPublish) {
        const idx = citizens.findIndex(c => c.device_uuid.toLowerCase() === citizen.device_uuid.toLowerCase());
        if (idx < 0) citizens.unshift(citizen);
        else citizens[idx] = { ...citizens[idx], ...citizen };
      }
      saveDiskCacheSafe();
    }
    // A retry after a partial commit also rechecks matching duplicate check-ins.
    if (checkins.size) {
      const ledger = await loadSurvivalLedger(true).catch(() => null);
      if (!ledger) return unavailable();
      let changed = false;
      for (const [id, time] of Array.from(checkins)) {
        const v = ledger.victims[id];
        if (v?.resolution === "ACTIVE" && time > v.detected_ms && store.get(id)?.status !== "SOS") {
          v.resolution = "RECOVERED";
          v.resolved_at_ms = nowMs;
          v.resolved_by = "sync_cache_checkin";
          changed = true;
        }
      }
      if (changed && !(await saveSurvivalLedger(ledger))) return unavailable();
    }
    if (updatedRecords.length > 0 && legacyEnabled()) {
      try {
        const rows = updatedRecords
          .filter((r) => isValidGps(r.lat, r.lng))
          .map((r) => ({
            device_id: r.device_uuid,
            lat: r.lat,
            lng: r.lng,
            status: r.status,
            sos_type: r.status === "SOS" ? "DTN_CACHED_SOS" : "DTN_CACHED_LOCATION",
            battery_level: r.battery_pct,
            notes: `${r.name} | DTN_SEQ:${r.seq} | GW:${r.relayed_via_gateway} | HOPS:${r.mesh_hops} | ACC:${Math.round(r.accuracy_radius_m)} | BAT:${r.battery_pct} | REASON:${r.sos_type} | STALE:${r.is_stale_gps ? 1 : 0} | PATH:${r.relay_path.join("->")} | CAPTURED:${r.captured_at_iso}`,
          }));
        for (let i = 0; i < rows.length; i += 100) {
          const chunk = rows.slice(i, i + 100);
          const { error } = await supabase.from("sos_alerts").insert(chunk);
          if (error) {
            supabaseError = error.message;
          } else {
            supabasePersisted += chunk.length;
          }
        }
      } catch (err: any) {
        supabaseError = err?.message || "supabase_insert_failed";
      }
    }

    return NextResponse.json(
      {
        success: true,
        batch_id: batchId,
        gateway_device_id: gatewayId,
        clear_epoch_ms: clearEpochMs,
        accepted_acks: acceptedAcks,
        rejected_count: rejected.length,
        rejected,
        total_synced: acceptedAcks.length,
        total_cached: store.size,
        supabase_persisted: supabasePersisted,
        ...(supabaseError ? { supabase_error: supabaseError } : {}),
      },
      { headers: corsHeaders }
    );
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: "Invalid DTN sync payload", details: err?.message || "parse_error" },
      { status: 400, headers: corsHeaders }
    );
  }
}
