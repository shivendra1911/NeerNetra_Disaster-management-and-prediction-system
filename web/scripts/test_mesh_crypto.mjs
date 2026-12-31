import assert from "assert/strict";
import crypto from "crypto";
// Tests use an ephemeral command center and never load deployment secrets.
const cc = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
process.env.COMMAND_CENTER_PRIVATE_KEY_B64 = cc.privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
process.env.COMMAND_CENTER_PUBLIC_KEY_B64 = cc.publicKey.export({type:"spki",format:"der"}).toString("base64");

const meshCrypto = await import("../src/lib/meshCrypto.ts");
const {
  verifySybilPow,
  pubFingerprint10,
  canonicalDtnMessage,
  canonicalWitnessMessage,
  verifyDtnSignature,
  verifyWitnessClaim,
  encryptSealedLocation,
  decryptSealedLocation,
  computeTriageScore,
  getCommandCenterPublicKeyB64,
} = meshCrypto;

const ccPub = getCommandCenterPublicKeyB64();
assert.ok(ccPub && ccPub.length > 40, "Missing COMMAND_CENTER_PUBLIC_KEY_B64");
assert.ok(process.env.COMMAND_CENTER_PRIVATE_KEY_B64, "Missing COMMAND_CENTER_PRIVATE_KEY_B64");

function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const fp10 = pubFingerprint10(pub);
  let pow = "";
  for (let i = 0; i < 300_000; i++) {
    const c = i.toString(16);
    if (verifySybilPow(pub, c)) {
      pow = c;
      break;
    }
  }
  assert.ok(pow, "Failed to solve 12-bit Sybil PoW");
  return { pub, priv: privateKey, fp10, pow };
}

function signMsg(priv, msg) {
  const s = crypto.createSign("SHA256");
  s.update(msg);
  s.end();
  return s.sign(priv).toString("base64");
}

// 1. Valid DTN signature + PoW check
const victim = makeDevice();
const witness = makeDevice();
const attacker = makeDevice();
const nowSec = Math.floor(Date.now() / 1000);

assert.equal(verifySybilPow(victim.pub, victim.pow), true, "Valid PoW must pass");
assert.equal(verifySybilPow(victim.pub, "deadbeef"), false, "Invalid PoW check (probabilistic check)");

const victimEntry = {
  id: "dev_victim_vec1",
  pub: victim.pub,
  pow: victim.pow,
  seq: 7,
  ts: nowSec - 15,
  st: "SOS",
  la: 26.24019,
  ln: 81.23576,
  bat: 64,
  is_stale_gps: false,
};
victimEntry.sig = signMsg(victim.priv, canonicalDtnMessage(victimEntry, victim.fp10));

const okRes = verifyDtnSignature(victimEntry);
assert.equal(okRes.status, "VERIFIED", `Expected VERIFIED, got ${JSON.stringify(okRes)}`);

// 2. Tamper GPS by 0.0001° -> must reject INVALID_SIG
const tampered = { ...victimEntry, la: 26.24029 };
const badRes = verifyDtnSignature(tampered);
assert.equal(badRes.status, "INVALID_SIG", "Tampered GPS must fail verification");

// 3. TOFU key swap -> attacker replaces pub with own keypair & valid sig for SAME device id
const swapped = {
  ...victimEntry,
  pub: attacker.pub,
  pow: attacker.pow,
  sig: signMsg(attacker.priv, canonicalDtnMessage({ ...victimEntry, pub: attacker.pub }, attacker.fp10)),
};
const tofuRes = verifyDtnSignature(swapped);
assert.equal(tofuRes.status, "INVALID_SIG", "TOFU key substitution must fail");
assert.equal(tofuRes.reason, "key_mismatch_tofu");

// 4. Legacy unsigned entry allowed during rollout
assert.equal(
  verifyDtnSignature({ id: "dev_legacy_1", seq: 1, ts: nowSec, st: "SAFE", la: 26.24, ln: 81.23, bat: 80 }).status,
  "LEGACY_UNSIGNED"
);

// 5. ECDH P-256 + HKDF-SHA256 + AES-256-GCM sealed non-SOS location
const privVictim = makeDevice();
const rawPrivEntry = {
  id: "dev_priv_vec1",
  pub: privVictim.pub,
  pow: privVictim.pow,
  seq: 3,
  ts: nowSec,
  st: "SAFE",
  la: 26.24019,
  ln: 81.23576,
  bat: 78,
  is_stale_gps: false,
};
rawPrivEntry.sig = signMsg(privVictim.priv, canonicalDtnMessage(rawPrivEntry, privVictim.fp10));
const sealed = encryptSealedLocation(ccPub, { la: 26.24019, ln: 81.23576, acc: 12, nm: "Citizen [Vivo]" });
assert.ok(sealed.epk && sealed.iv && sealed.ct && sealed.grid, "Sealed envelope missing fields");
const wireEntry = { ...rawPrivEntry, la: 0, ln: 0, ...sealed };
// Decrypt FIRST, then verify ECDSA signature!
const decrypted = decryptSealedLocation(wireEntry);
assert.ok(decrypted, "Failed to decrypt sealed location");
assert.equal(decrypted.la, 26.24019);
assert.equal(decrypted.ln, 81.23576);
assert.equal(decrypted.nm, "Citizen [Vivo]");
assert.equal(
  verifyDtnSignature({ ...wireEntry, la: decrypted.la, ln: decrypted.ln }).status,
  "VERIFIED",
  "Decrypted sealed entry must verify ECDSA"
);

// Tampered ciphertext must fail GCM authentication
const badCt = Buffer.from(sealed.ct, "base64");
badCt[0] ^= 0xff;
assert.equal(decryptSealedLocation({ ...sealed, ct: badCt.toString("base64") }), null);

// 6. Double-signed witness claim (valid + bad witness sig + self-witness)
const claim = {
  witness_id: "dev_witness_vec1",
  witness_pub: witness.pub,
  witness_pow: witness.pow,
  witness_sig: "",
  victim_entry: victimEntry,
  cause: "SILENT_CLUSTER",
  phi: 7.4,
  last_rssi_dbm: -64,
  rssi_slope: -0.1,
  last_bat: 64,
  shock_corroborated: true,
  detected_ts: nowSec,
};
claim.witness_sig = signMsg(witness.priv, canonicalWitnessMessage(claim));
assert.equal(verifyDtnSignature({...victimEntry, pow: undefined}).status, "INVALID_SIG");
assert.equal(verifyWitnessClaim({...claim, witness_pow: undefined}).ok, false);
assert.equal(verifyWitnessClaim(claim).ok, true, "Valid double-signed witness claim must pass");

assert.equal(
  verifyWitnessClaim({ ...claim, witness_sig: Buffer.from("forged").toString("base64") }).ok,
  false,
  "Bad witness sig must fail"
);
assert.equal(
  verifyWitnessClaim({ ...claim, witness_id: victimEntry.id }).ok,
  false,
  "Self-witness must fail"
);

// 7. START-style Triage Score ordering
const sSosLowBat = computeTriageScore({ status: "SOS", batteryPct: 10, capturedAtMs: Date.now() });
const sSilentShock = computeTriageScore({ status: "SAFE", silenceCause: "SILENT_CLUSTER", batteryPct: 60, shockCorroborated: true, capturedAtMs: Date.now() });
const sSosHighBat = computeTriageScore({ status: "SOS", batteryPct: 90, capturedAtMs: Date.now() });
const sSuspect = computeTriageScore({ status: "SAFE", silenceCause: "SUSPECT_SILENT", batteryPct: 60, capturedAtMs: Date.now() });
const sBatDead = computeTriageScore({ status: "SAFE", silenceCause: "BATTERY_DEAD", batteryPct: 4, capturedAtMs: Date.now() });
const sSafe = computeTriageScore({ status: "SAFE", batteryPct: 90, capturedAtMs: Date.now() });

assert.ok(sSosLowBat > sSilentShock, `SOS+10% (${sSosLowBat}) > SILENT_CLUSTER+shock (${sSilentShock})`);
assert.ok(sSilentShock > sSosHighBat, `SILENT_CLUSTER+shock (${sSilentShock}) > SOS+90% (${sSosHighBat})`);
assert.ok(sSosHighBat > sSuspect, `SOS+90% (${sSosHighBat}) > SUSPECT_SILENT (${sSuspect})`);
assert.ok(sSuspect > sBatDead, `SUSPECT_SILENT (${sSuspect}) > BATTERY_DEAD (${sBatDead})`);
assert.ok(sBatDead > sSafe, `BATTERY_DEAD (${sBatDead}) > SAFE (${sSafe})`);

console.log("MESH_CRYPTO_ALL_ASSERTIONS_PASSED", {
  fp10: victim.fp10,
  pow: victim.pow,
  triageOrder: { sSosLowBat, sSilentShock, sSosHighBat, sSuspect, sBatDead, sSafe },
});
