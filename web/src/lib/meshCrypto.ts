import crypto from "crypto";

export type SigStatus = "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG";

export interface SealedEnvelope {
  epk: string; // ephemeral EC P-256 public key SPKI DER base64
  iv: string;  // 12-byte GCM IV base64
  ct: string;  // ciphertext + 16-byte GCM auth tag base64
  grid?: string; // coarse ~500m grid hash for spatial awareness without leaking exact address
}

export interface DtnSignedFields {
  id: string;
  pub?: string;
  sig?: string;
  pow?: string;
  seq: number;
  ts: number; // epoch seconds
  st: string;
  la: number;
  ln: number;
  bat: number;
  is_stale_gps?: boolean;
  enc?: string;
  epk?: string;
  iv?: string;
  ct?: string;
  grid?: string;
}

export interface WitnessClaimInput {
  witness_id: string;
  witness_pub: string;
  witness_sig: string;
  witness_pow?: string;
  victim_entry: DtnSignedFields;
  cause: "BATTERY_DEAD" | "LEFT_RANGE" | "SUSPECT_SILENT" | "SILENT_CLUSTER";
  phi: number;
  last_rssi_dbm?: number;
  rssi_slope?: number;
  last_bat: number;
  shock_corroborated?: boolean;
  detected_ts: number; // epoch seconds
}

declare global {
  var __NEERNETRA_TOFU_KEYS__: Map<string, string> | undefined;
}

function getTofuMap(): Map<string, string> {
  if (!global.__NEERNETRA_TOFU_KEYS__) {
    global.__NEERNETRA_TOFU_KEYS__ = new Map<string, string>();
  }
  return global.__NEERNETRA_TOFU_KEYS__;
}

export const POW_ZERO_BITS = 12;

export function sha256Bytes(input: Buffer | string): Buffer {
  return crypto.createHash("sha256").update(input).digest();
}

export function pubFingerprint10(spkiB64: string): string {
  const der = Buffer.from(spkiB64, "base64");
  return sha256Bytes(der).toString("hex").slice(0, 10);
}

/** Verify lightweight 12-bit leading-zero Sybil Proof-of-Work: sha256(spki_b64 + ":" + pow). */
export function verifySybilPow(spkiB64: string, pow?: string, requiredBits = POW_ZERO_BITS): boolean {
  if (!spkiB64 || !pow) return false;
  const digest = sha256Bytes(`${spkiB64}:${pow}`);
  let bits = 0;
  for (let i = 0; i < digest.length; i++) {
    const b = digest[i];
    if (b === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(b) - 24;
    break;
  }
  return bits >= requiredBits;
}

export function canonicalDtnMessage(e: DtnSignedFields, fp10: string): string {
  const laStr = Number(e.la || 0).toFixed(5);
  const lnStr = Number(e.ln || 0).toFixed(5);
  const tsSec = e.ts > 10_000_000_000 ? Math.floor(e.ts / 1000) : Math.floor(Number(e.ts) || 0);
  const bat = Math.max(0, Math.min(100, Math.round(Number(e.bat) || 0)));
  const stale = e.is_stale_gps ? 1 : 0;
  return `v1|${String(e.id).trim()}|${fp10}|${Math.floor(Number(e.seq) || 0)}|${tsSec}|${String(e.st || "SAFE").toUpperCase()}|${laStr}|${lnStr}|${bat}|${stale}`;
}

export function canonicalWitnessMessage(c: WitnessClaimInput): string {
  const v = c.victim_entry;
  const vTs = v.ts > 10_000_000_000 ? Math.floor(v.ts / 1000) : Math.floor(Number(v.ts) || 0);
  const dTs = c.detected_ts > 10_000_000_000 ? Math.floor(c.detected_ts / 1000) : Math.floor(Number(c.detected_ts) || 0);
  const phi10 = Math.round((Number(c.phi) || 0) * 10);
  const bat = Math.max(0, Math.min(100, Math.round(Number(c.last_bat) || 0)));
  const shock = c.shock_corroborated ? 1 : 0;
  return `w1|${String(c.witness_id).trim()}|${String(v.id).trim()}|${Math.floor(Number(v.seq) || 0)}|${vTs}|${c.cause}|${phi10}|${bat}|${shock}|${dTs}`;
}

/** Verify ECDSA P-256 signature (DER base64) against SPKI DER base64 public key. */
export interface HazardVoteInput {
  reporter_id: string;
  hid: string;
  vote: "FLOOD" | "CLEAR";
  lat: number;
  lng: number;
  r: number;
  ts: number;
  pub: string;
  pow: string;
  sig: string;
}

export function canonicalHazardMessage(v: HazardVoteInput): string {
  const laStr = Number(v.lat || 0).toFixed(5);
  const lnStr = Number(v.lng || 0).toFixed(5);
  const tsSec = v.ts > 10_000_000_000 ? Math.floor(v.ts / 1000) : Math.floor(Number(v.ts) || 0);
  const r = Math.max(10, Math.min(200, Math.round(Number(v.r) || 50)));
  const vote = v.vote === "CLEAR" ? "CLEAR" : "FLOOD";
  return `h1|${String(v.reporter_id || "").trim()}|${String(v.hid || "").trim()}|${vote}|${laStr}|${lnStr}|${r}|${tsSec}`;
}

export function verifyHazardVote(v: HazardVoteInput, pin = true): { ok: boolean; reason?: string } {
  const pub = String(v.pub || "").trim();
  const sig = String(v.sig || "").trim();
  if (!pub || !sig) return { ok: false, reason: "missing_pub_or_sig" };
  if (!verifySybilPow(pub, v.pow)) return { ok: false, reason: "invalid_pow" };
  const msg = canonicalHazardMessage(v);
  if (!verifyEcdsaP256(pub, msg, sig)) return { ok: false, reason: "bad_ecdsa_signature" };
  if (pin && !checkAndPinDeviceKey(v.reporter_id, pub)) return { ok: false, reason: "tofu_key_mismatch" };
  return { ok: true };
}

export function verifyEcdsaP256(spkiB64: string, message: string, sigB64: string): boolean {
  try {
    if (!spkiB64 || !sigB64) return false;
    const keyObj = crypto.createPublicKey({
      key: Buffer.from(spkiB64, "base64"),
      format: "der",
      type: "spki",
    });
    if (keyObj.asymmetricKeyType !== "ec" || keyObj.asymmetricKeyDetails?.namedCurve !== "prime256v1") return false;
    const verifier = crypto.createVerify("SHA256");
    verifier.update(message, "utf8");
    verifier.end();
    return verifier.verify(keyObj, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

/** TOFU pin check: rejects key substitution attacks against an already-known device_uuid. */
export function checkAndPinDeviceKey(deviceId: string, spkiB64: string): boolean {
  const id = String(deviceId || "").trim().toLowerCase();
  if (!id || !spkiB64) return false;
  const map = getTofuMap();
  const existing = map.get(id);
  if (existing) {
    return existing === spkiB64;
  }
  map.set(id, spkiB64);
  if (map.size > 5000) {
    const firstKey = map.keys().next().value;
    if (firstKey) map.delete(firstKey);
  }
  return true;
}

export function verifyDtnSignature(entry: DtnSignedFields, pin = true): {
  status: SigStatus;
  reason?: string;
  fp10?: string;
} {
  const pub = String(entry.pub || "").trim();
  const sig = String(entry.sig || "").trim();
  // Backward-compatibility: older installed APKs omit pub/sig during rollout
  if (!pub && !sig) {
    return { status: "LEGACY_UNSIGNED" };
  }
  if (!pub || !sig) {
    return { status: "INVALID_SIG", reason: "missing_pub_or_sig" };
  }
  if (!verifySybilPow(pub, entry.pow)) {
    return { status: "INVALID_SIG", reason: "invalid_pow" };
  }
  const fp10 = pubFingerprint10(pub);
  const msg = canonicalDtnMessage(entry, fp10);
  if (!verifyEcdsaP256(pub, msg, sig)) {
    return { status: "INVALID_SIG", reason: "bad_ecdsa_signature" };
  }
  if (pin && !checkAndPinDeviceKey(entry.id, pub)) {
    return { status: "INVALID_SIG", reason: "key_mismatch_tofu" };
  }
  return { status: "VERIFIED", fp10 };
}

export function verifyWitnessClaim(claim: WitnessClaimInput, pin = true): {
  ok: boolean;
  reason?: string;
  victimSigStatus: SigStatus;
  witnessSigStatus: SigStatus;
} {
  if (!claim || !claim.victim_entry || typeof claim.victim_entry.id !== "string" || typeof claim.witness_id !== "string" || !claim.witness_id.trim()) {
    return { ok: false, reason: "malformed_claim", victimSigStatus: "INVALID_SIG", witnessSigStatus: "INVALID_SIG" };
  }
  const victimCheck = verifyDtnSignature(claim.victim_entry, pin);
  if (victimCheck.status === "INVALID_SIG") {
    return {
      ok: false,
      reason: `victim_${victimCheck.reason}`,
      victimSigStatus: "INVALID_SIG",
      witnessSigStatus: "LEGACY_UNSIGNED",
    };
  }
  if (!claim.witness_pub || !claim.witness_sig) {
    return {
      ok: false,
      reason: "witness_missing_signature",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "INVALID_SIG",
    };
  }
  if (claim.witness_pub === claim.victim_entry.pub || claim.witness_id.trim().toLowerCase() === claim.victim_entry.id.trim().toLowerCase()) {
    return {
      ok: false,
      reason: "self_witness_disallowed",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "INVALID_SIG",
    };
  }
  if (!verifySybilPow(claim.witness_pub, claim.witness_pow)) {
    return {
      ok: false,
      reason: "witness_invalid_pow",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "INVALID_SIG",
    };
  }
  const wMsg = canonicalWitnessMessage(claim);
  const wOk = verifyEcdsaP256(claim.witness_pub, wMsg, claim.witness_sig);
  if (!wOk) {
    return {
      ok: false,
      reason: "witness_bad_signature",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "INVALID_SIG",
    };
  }
  if (pin && victimCheck.status === "VERIFIED" && !checkAndPinDeviceKey(claim.witness_id, claim.witness_pub)) {
    return {
      ok: false,
      reason: "witness_key_mismatch_tofu",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "INVALID_SIG",
    };
  }
  // Require signed victim entry for VERIFIED witness claims
  if (victimCheck.status !== "VERIFIED") {
    return {
      ok: false,
      reason: "victim_unsigned",
      victimSigStatus: victimCheck.status,
      witnessSigStatus: "VERIFIED",
    };
  }
  return { ok: true, victimSigStatus: "VERIFIED", witnessSigStatus: "VERIFIED" };
}

export function getCommandCenterPublicKeyB64(): string {
  return String(process.env.COMMAND_CENTER_PUBLIC_KEY_B64 || "").trim();
}

/** Hybrid ECDH P-256 + HKDF-SHA256 + AES-256-GCM decryptor for sealed non-SOS locations. */
export function decryptSealedLocation(envelope: {
  epk?: string;
  iv?: string;
  ct?: string;
}): { la: number; ln: number; acc?: number; nm?: string } | null {
  const privB64 = String(process.env.COMMAND_CENTER_PRIVATE_KEY_B64 || "").trim();
  if (!privB64 || !envelope?.epk || !envelope?.iv || !envelope?.ct) return null;
  try {
    const privKey = crypto.createPrivateKey({
      key: Buffer.from(privB64, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const ephPub = crypto.createPublicKey({
      key: Buffer.from(envelope.epk, "base64"),
      format: "der",
      type: "spki",
    });
    const sharedSecret = crypto.diffieHellman({ privateKey: privKey, publicKey: ephPub });
    const aesKey = crypto.hkdfSync(
      "sha256",
      sharedSecret,
      Buffer.from("neernetra-dtn-v1", "utf8"),
      Buffer.from("sealed-loc", "utf8"),
      32
    );
    const ctBuf = Buffer.from(envelope.ct, "base64");
    if (ctBuf.length <= 16) return null;
    const authTag = ctBuf.subarray(ctBuf.length - 16);
    const ciphertext = ctBuf.subarray(0, ctBuf.length - 16);
    const ivBuf = Buffer.from(envelope.iv, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(aesKey), ivBuf);
    decipher.setAuthTag(authTag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const obj = JSON.parse(plain);
    if (typeof obj?.la === "number" && typeof obj?.ln === "number") {
      return {
        la: obj.la,
        ln: obj.ln,
        acc: typeof obj.acc === "number" ? obj.acc : undefined,
        nm: typeof obj.nm === "string" ? obj.nm : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Server-side encryption helper (used by tests & verification vectors). */
export function encryptSealedLocation(
  recipientSpkiB64: string,
  payload: { la: number; ln: number; acc?: number; nm?: string }
): SealedEnvelope {
  const recPub = crypto.createPublicKey({
    key: Buffer.from(recipientSpkiB64, "base64"),
    format: "der",
    type: "spki",
  });
  const eph = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sharedSecret = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recPub });
  const aesKey = crypto.hkdfSync(
    "sha256",
    sharedSecret,
    Buffer.from("neernetra-dtn-v1", "utf8"),
    Buffer.from("sealed-loc", "utf8"),
    32
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(aesKey), iv);
  const pt = Buffer.from(JSON.stringify(payload), "utf8");
  const ct = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
  const grid = `${payload.la.toFixed(2)},${payload.ln.toFixed(2)}`;
  return {
    epk: eph.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    iv: iv.toString("base64"),
    ct: ct.toString("base64"),
    grid,
  };
}

/** START-style Battery-Urgency Triage Score (0-100) for /rescue queue sorting. */
export function computeTriageScore(input: {
  status?: string;
  silenceCause?: string;
  batteryPct?: number;
  shockCorroborated?: boolean;
  capturedAtMs?: number;
}): number {
  const st = String(input.status || "SAFE").toUpperCase();
  const cause = String(input.silenceCause || "").toUpperCase();
  let score = 5;
  if (st === "SOS") score = 70;
  else if (cause === "SILENT_CLUSTER") score = 68;
  else if (cause === "SUSPECT_SILENT") score = 42;
  else if (st === "HELPING") score = 30;
  else if (cause === "BATTERY_DEAD") score = 20;
  else if (cause === "LEFT_RANGE") score = 8;

  const bat = Number.isFinite(Number(input.batteryPct)) ? Number(input.batteryPct) : 80;
  if (st === "SOS" || cause === "SILENT_CLUSTER" || cause === "SUSPECT_SILENT") {
    if (bat > 0 && bat <= 15) score += 25;
    else if (bat > 0 && bat <= 25) score += 15;
  }
  if (input.shockCorroborated) score += 8;

  if (input.capturedAtMs && Number.isFinite(input.capturedAtMs)) {
    const ageHours = Math.max(0, (Date.now() - input.capturedAtMs) / 3_600_000);
    score -= Math.min(18, Math.floor(ageHours * 1.5));
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}
