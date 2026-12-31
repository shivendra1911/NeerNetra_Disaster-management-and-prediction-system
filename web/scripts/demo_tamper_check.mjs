// Safe live stage demo: proves the production portal REJECTS a GPS-tampered signed witness claim with HTTP 403.
// Writes nothing to Firestore because the tampered packet is rejected before persistence.
import crypto from "crypto";

const TARGET = process.env.PORTAL_URL || "https://data-sih-three.vercel.app";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}
function solvePow(spkiB64) {
  for (let i = 0; i < 300_000; i++) {
    const c = i.toString(16);
    const d = sha256(`${spkiB64}:${c}`);
    if (d[0] === 0 && (d[1] & 0xf0) === 0) return c;
  }
  throw new Error("PoW failed");
}
function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const fp10 = sha256(Buffer.from(pub, "base64")).toString("hex").slice(0, 10);
  return { pub, priv: privateKey, fp10, pow: solvePow(pub) };
}
function sign(priv, msg) {
  const s = crypto.createSign("SHA256");
  s.update(msg);
  s.end();
  return s.sign(priv).toString("base64");
}

const victim = makeDevice();
const witness = makeDevice();
const nowSec = Math.floor(Date.now() / 1000);
const origLat = 31.70870; // Hamirpur
const origLng = 76.52700;

const victimEntry = {
  id: `dev_demo_v_${nowSec}`,
  pub: victim.pub,
  pow: victim.pow,
  seq: 3,
  ts: nowSec - 20,
  st: "SAFE",
  la: origLat,
  ln: origLng,
  bat: 72,
  is_stale_gps: false,
};
victimEntry.sig = sign(
  victim.priv,
  `v1|${victimEntry.id}|${victim.fp10}|${victimEntry.seq}|${victimEntry.ts}|${victimEntry.st}|${origLat.toFixed(5)}|${origLng.toFixed(5)}|${victimEntry.bat}|0`
);

const claim = {
  witness_id: `dev_demo_w_${nowSec}`,
  witness_pub: witness.pub,
  witness_pow: witness.pow,
  victim_entry: { ...victimEntry, la: Number((origLat + 0.0001).toFixed(5)) }, // TAMPER 1 DIGIT (~11 meters)!
  cause: "SILENT_CLUSTER",
  phi: 7.2,
  last_rssi_dbm: -64,
  rssi_slope: -0.1,
  last_bat: 72,
  shock_corroborated: true,
  detected_ts: nowSec,
};
claim.witness_sig = sign(
  witness.priv,
  `w1|${claim.witness_id}|${victimEntry.id}|${victimEntry.seq}|${victimEntry.ts}|${claim.cause}|${Math.round(claim.phi * 10)}|${claim.last_bat}|1|${nowSec}`
);

console.log(`Sending tampered GPS (${origLat.toFixed(5)} -> ${claim.victim_entry.la.toFixed(5)}) to ${TARGET}/api/survival/report ...`);
const res = await fetch(`${TARGET}/api/survival/report`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(claim),
});
const body = await res.json();
console.log(`HTTP ${res.status}`, body);
if (res.status !== 403) {
  process.exit(1);
}
console.log("TAMPER_REJECTED_OK");
