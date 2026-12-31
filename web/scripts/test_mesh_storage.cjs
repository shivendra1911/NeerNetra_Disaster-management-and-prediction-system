// Offline route tests. No server, credentials, third-party persistence or OS cache files.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const ts = require("typescript");
const root = path.join(__dirname, "../src");
const modules = new Map();
function load(name) {
  const file = path.resolve(root, name) + ".ts";
  if (modules.has(file)) return modules.get(file);
  const out = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true}
  });
  const exports = {};
  modules.set(file, exports);
  const localRequire = id => {
    if (id === "@/lib/supabase") return {supabase:{
      from:()=>({insert:async rows=>{
        if(fail==="write")return {error:{message:"Unavailable"}};
        for(const r of rows)saved.set(r.__receiptId,r);
        return {error:null};
      }})
    }};
    if (id === "fs") return {existsSync: () => false, writeFileSync() {}, renameSync() {}};
    if (id.startsWith("@/")) return load(id.slice(2));
    if (id.startsWith(".")) return load(path.resolve(path.dirname(file),id));
    return require(id);
  };
  new Function("exports", "require", out.outputText)(exports, localRequire);
  return exports;
}

let revision = 0, fail = "", reads = 0;
const docs = new Map(),saved=new Map();
process.env.NODE_ENV = "test";
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = "";
process.env.FIREBASE_PROJECT_ID = "offline";
process.env.FIREBASE_CLIENT_EMAIL = "local@example.invalid";
process.env.FIREBASE_PRIVATE_KEY = "unused";
global.__NEERNETRA_FS_TOKEN__ = {token:"offline", expiresAt:Date.now()+3600000};
global.fetch = async (url, options) => {
  const u = new URL(url), key = u.pathname.split("/").pop();
  assert.equal(u.hostname,"firestore.googleapis.com");
  const doc = docs.get(key);
  if (options.method === "GET") {
    reads++;
    if (fail === "read") return new Response(null,{status:429});
    return doc ? Response.json(doc) : new Response(null,{status:404});
  }
  if (fail === "write") return new Response(null,{status:503});
  if (doc ? u.searchParams.get("currentDocument.updateTime") !== doc.updateTime :
      u.searchParams.get("currentDocument.exists") !== "false") return new Response(null,{status:409});
  const next = {...JSON.parse(options.body), updateTime:new Date(++revision).toISOString()};
  docs.set(key,next);
  return Response.json(next);
};
const cc = crypto.generateKeyPairSync("ec",{namedCurve:"prime256v1"});
const pub = kp => kp.publicKey.export({type:"spki",format:"der"}).toString("base64");
process.env.COMMAND_CENTER_PRIVATE_KEY_B64 = cc.privateKey.export({type:"pkcs8",format:"der"}).toString("base64");
const mesh = load("lib/meshCrypto");
const ledger = load("lib/survivalLedgerStore");
const report = load("app/api/survival/report/route");
const resolve = load("app/api/survival/resolve/route");
const sync = load("app/api/mesh/sync-cache/route");
const post = (route, body) => route.POST(new Request("http://localhost/",{method:"POST",body:JSON.stringify(body)}));
const doc = key => JSON.parse(docs.get(key).fields.json.stringValue);
const now = Math.floor(Date.now()/1000);
function device(id) {
  const kp = crypto.generateKeyPairSync("ec",{namedCurve:"prime256v1"});
  const key = pub(kp);
  let n = 1;
  while (!mesh.verifySybilPow(key,String(n))) n++;
  return {id, pub:key, pow:String(n), sign: msg => crypto.sign("sha256", Buffer.from(msg), kp.privateKey).toString("base64")};
}
const a = device("dev_01a0000001"), b = device("dev_01a0000002"), w = device("dev_01a0000003");
function entry(d, seq, ts) {
  const v = {id:d.id, pub:d.pub, pow:d.pow, seq, ts, bat:53, st:"SAFE", la:26.24, ln:81.23};
  v.sig = d.sign(mesh.canonicalDtnMessage(v,mesh.pubFingerprint10(v.pub)));
  return {...v, ...mesh.encryptSealedLocation(pub(cc),{la:v.la,ln:v.ln}), la:0,ln:0};
}
function claim(d, time = now-20) {
  const c = {victim_entry:entry(d,1,now-60), witness_id:w.id, witness_pub:w.pub, witness_pow:w.pow,
    cause:"SILENT_CLUSTER",phi:6.1,last_bat:53,shock_corroborated:true,detected_ts:time};
  return {...c, witness_sig:w.sign(mesh.canonicalWitnessMessage(c))};
}
async function run() {
  assert.equal((await sync.DELETE()).status,405);
  const sos=load("app/api/sos/trigger/route");
  const msg={device_uuid:a.id,lat:26.24,lng:81.23,status:"SAFE",timestamp:new Date().toISOString(),sos_type:"CHECKIN"};
  fail="write";
  assert.equal((await post(sos,msg)).status,503);
  assert.equal(saved.size,0);
  assert.equal((await (await sos.GET()).json()).total,0);
  fail="";
  const ack=await (await post(sos,msg)).json();
  assert.equal(ack.persisted,true);assert.equal(ack.citizen.status,"SAFE");
  assert.equal(ack.citizen.battery_pct,undefined);
  assert.equal(ack.event.created_at,msg.timestamp);
  assert.equal((await (await post(sos,msg)).json()).message_id,ack.message_id);
  assert.equal(saved.size,1);
  assert.equal((await (await sos.GET()).json()).total,1);
  assert.equal((await post(sos,{...msg,lat:null})).status,400);
  assert.equal((await post(sos,{...msg,simulated:true})).status,400);
  assert.equal((await post(sos,{...msg,timestamp:new Date(Date.now()-86500000).toISOString()})).status,422);
  assert.equal((await post(sos,{...msg,status:"SOS",timestamp:new Date(Date.now()-65000).toISOString()})).status,200);
  assert.equal(global.__NEERNETRA_CITIZENS__[0].status,"SAFE");
  console.log("PORTAL_RECEIPT_TESTS_PASSED");
  const [first, other] = await Promise.all([ledger.loadSurvivalLedger(true),ledger.loadSurvivalLedger(true)]);
  assert.equal(await ledger.saveSurvivalLedger(first),true);
  assert.equal(await ledger.saveSurvivalLedger(other),false);
  const [u,v] = await Promise.all([ledger.loadSurvivalLedger(true),ledger.loadSurvivalLedger(true)]);
  u.dispatches.one = "saved";
  assert.equal(await ledger.saveSurvivalLedger(u),true);
  assert.equal(await ledger.saveSurvivalLedger(v),false);
  assert.equal(doc("survival_ledger").dispatches.one,"saved");
  assert.equal((await post(report,claim(a,now+600))).status,400);
  const c = claim(a);
  assert.equal((await post(report,c)).status,200);
  assert.equal(doc("survival_ledger").victims[a.id].cause,"SUSPECT_SILENT");
  assert.equal((await post(report,claim(b))).status,200);
  assert.equal(doc("survival_ledger").victims[a.id].cause,"SILENT_CLUSTER");
  assert.equal(Object.keys(doc("mesh_device_pins_v1")).length,3);
  assert.equal((await post(resolve,{action:"RECOVERED",victim_id:a.id,observed_ms:(now-90)*1000})).status,200);
  assert.equal(doc("survival_ledger").victims[a.id].resolution,"ACTIVE");
  const batch = {entries:[entry(a,2,now)]};
  fail="write";
  assert.equal((await post(sync,batch)).status,503);
  assert.equal(docs.has("dtn_cache"),false);
  fail="";
  assert.equal((await post(sync,batch)).status,200);
  assert.equal(doc("dtn_cache").entries[0].sig_status,"VERIFIED");
  assert.equal(doc("survival_ledger").victims[a.id].resolution,"RECOVERED");
  assert.equal((await post(report,c)).status,200);
  assert.equal(doc("survival_ledger").victims[a.id].resolution,"RECOVERED");
  // A re-enrollment that needs review must not delay an unrelated check-in.
  const fresh = device("dev_01a0000004");
  global.__NEERNETRA_TOFU_KEYS__ = undefined;
  global.__NEERNETRA_FS_STATE_DOCS__ = undefined;
  const mixed = await post(sync,{entries:[entry(device(a.id),3,now), entry(fresh,1,now)]});
  assert.equal(mixed.status,200);
  const payload = await mixed.json();
  assert.equal(payload.rejected_count,1);
  assert.deepEqual(payload.accepted_acks,[{id:fresh.id,seq:1}]);
  {
  const motion=load('lib/tremor');
  const submit=load('app/api/landslide/report/route'), active=load('app/api/landslide/active-sectors/route');
  const sample=(i)=>({device_id:'dev_abcde'+i,lat:27.001+i*0.001,lng:77,tremor_g:0.12,duration_s:30,
    timestamp:Date.now()-2000+i,total_active_phones:10});
  for(const extra of [{simulated:true},{forceQuorum:true},{timestamp:Date.now()-61000},{lat:null},{device_id:'demo'},
    {duration_s:29},{tremor_g:0.5},{total_active_phones:0},{timestamp:Date.now()+7000}]){
    assert.equal((await post(submit,{...sample(1),...extra})).status,422);
  }
  assert.equal((await post(load('app/api/landslide/simulate-quorum/route'),{})).status,410);
  const rows=[1,2,3,4].map(sample);
  const first=await post(submit,{reports:rows.slice(0,3)});
  assert.equal(first.status,200);
  const result=await first.json();
  assert.equal(result.status,'PENDING_QUORUM');
  assert.equal(result.quorum_threshold,4);
  assert.equal((await (await post(submit,rows[0])).json()).changed,false);
  assert.equal((await (await post(submit,rows[3])).json()).status,'QUORUM_REACHED');
  global.__NEERNETRA_FS_STATE_DOCS__=undefined;
  const snapshot=await (await active.GET()).json();
  assert.equal(snapshot.sectors[0].reporting_count,4);
  assert.equal(snapshot.sectors[0].has_active_directive,false);
  assert.deepEqual(motion.sectors(doc('landslide_state').reports,Date.now()+60000),[]);
  const far={...sample(5),lat:29};
  assert.equal(motion.sectors([...rows,far],Date.now()).length,2);
  const a1=sample(6),a2=sample(7);
  const multi=await Promise.all([post(submit,a1),post(submit,a2)]);
  assert(multi.every(r=>r.ok));
  assert.equal((await (await active.GET()).json()).sectors[0].reporting_count,6);
  console.log('OFFLINE_MOTION_PORTAL_TESTS_PASSED');
  fail="read";
  assert.equal((await active.GET()).status,503);
  }
  assert.equal((await post(report,claim(b))).status,503);
  const n = reads;
  assert.equal((await post(report,claim(b))).status,503);
  assert.equal(reads,n);
  console.log("OFFLINE_MESH_STORAGE_TESTS_PASSED");
}
run().catch(e=>{console.error(e.message,e.stack.split("\\n").slice(-3));process.exitCode=1});
