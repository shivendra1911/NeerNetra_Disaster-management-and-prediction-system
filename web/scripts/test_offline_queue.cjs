// Exercise the real Android JS queue and HTTP receipt logic without a network.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),ts=require("typescript");
const mem=new Map();
let badDisk=false,send;
const storage={
 async getItem(k){await new Promise(resolve=>setImmediate(resolve));return mem.get(k)??null;},
 async setItem(k,v){if(badDisk)throw Error("Storage unavailable");mem.set(k,v);}
};
function load(file){
 const source=fs.readFileSync(path.join(__dirname,"../../mobile/src/services",file+".ts"),"utf8");
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
 const exports={};
 const localRequire=id=>{
   if(id.includes("async-storage"))return storage;
   if(id==="./offlineStorage")return queue;
   if(id==="react-native")return {Platform:{OS:"android",constants:{}}};
   if(id==="./locationService")return {};
   throw Error("unexpected dependency "+id);
 };
 new Function("exports","require","fetch",js)(exports,localRequire,(url,opts)=>{
   assert.equal(new URL(url).protocol,"https:");
   assert.equal(new URL(url).pathname,"/api/sos/trigger");
   return send(JSON.parse(opts.body));
 });
 return exports;
}
const queue=load("offlineStorage"),api=load("api");
const row=(id)=>({device_uuid:"dev_"+String(id).padStart(10,"0"),status:"SOS",sos_type:"GENERAL",
  timestamp:new Date(Date.now()-1000).toISOString(),lat:24,lng:79,notes:"",is_mesh_relayed:false});
const save=queue.saveSOSToOfflineQueue, get=queue.getOfflineSOSQueue;
const ok=item=>Response.json({success:true,persisted:true,message_id:"r",event:{...item,id:"r",created_at:item.timestamp}});
async function test(){
 const rows=Array.from({length:100},(_,i)=>row(i));
 await Promise.all([...rows,...rows].map(save));
 assert.equal((await get()).length,100);
 await Promise.all([queue.acknowledgeQueued(rows[0]),save(row(101))]);
 assert.equal((await get()).length,100);
 mem.clear();
 badDisk=true;
 await assert.rejects(save(rows[0]));
 badDisk=false;
 await save(rows[0]);await save(rows[1]);
 send=async item=>{
   if(item.device_uuid===rows[0].device_uuid){await save(rows[2]);return ok(item);}
   return new Response(null,{status:503});
 };
 const drain=api.flushOfflineSOSQueue();
 assert.equal(drain,api.flushOfflineSOSQueue());
 assert.equal(await drain,1);
 assert.deepEqual(await get(),rows.slice(1,3));
 send=()=>Response.json({success:true});
 assert.equal(await api.flushOfflineSOSQueue(),0);
 send=item=>ok({...item,status:"SAFE"});
 assert.equal(await api.flushOfflineSOSQueue(),0);
 send=()=>{throw Error("network unavailable")};
 assert.equal((await api.sendSOSPayload(rows[1])).success,false);
 assert.equal((await get()).length,2);
 send=ok;
 assert.equal(await api.flushOfflineSOSQueue(),2);
 const old={...row(5),timestamp:new Date(Date.now()-86500000).toISOString()};
 await save(old);await save(rows[4]);
 assert.equal(await api.flushOfflineSOSQueue(),1);
 assert.deepEqual(await get(),[old]);
 const key=Array.from(mem.keys())[0];
 mem.set(key,"{");
 await assert.rejects(save(rows[5]));
 assert.equal(mem.get(key),"{");
 console.log("OFFLINE_QUEUE_AND_RECEIPT_TESTS_PASSED");
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
