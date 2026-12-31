// Android bridge boundary integration, using the app's encoder, decoder and event handlers.
const ts=require('typescript'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const code=fs.readFileSync(path.join(__dirname,'../../mobile/src/services/bluetoothMesh.ts'),'utf8');
const factory=new Function('exports','require','console',ts.transpileModule(code,{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}
}).outputText);
const emitted=[],wire=[];
const quiet={log(){},warn(){},error(){},debug(){}};
const id=i=>'dev_00000000'+String(i).padStart(2,'0');
const phones=Array.from({length:10},(_,pos)=>{
  const n=pos+1,out={};
  const bridge=new Proxy({notifyAllCentrals:async raw=>wire.push(JSON.parse(Buffer.from(raw,'base64').toString()))},
      {get:(obj,k)=>obj[k]|| (async()=>true)});
  factory(out,key=>{
    if(key==='react-native')return {Platform:{OS:'android'},DeviceEventEmitter:{emit:(name,data)=>emitted.push([n,name,data])}};
    if(key==='./gattServerBridge')return bridge;
    if(key.includes('async-storage'))return {getItem:async()=>null,setItem:async()=>{}};
    return {};
  },quiet);
  const app=out.meshEngine;
  app.myDeviceId=id(n);app.myName='Identical GROUP name';app.nativeDualRoleActive=true;
  return app;
});
function deliver(t,d,ble=false){
  const pkt=wire.shift();assert(pkt);assert.equal(pkt.d,id(d));assert.equal(pkt.t,t);
  if(ble)assert.equal(pkt.bleOnly,true);
  const payload=Buffer.from(JSON.stringify({...pkt,ttl:pkt.ttl-6})).toString('base64');
  phones.forEach(p=>{p.handleIncomingPacket('link',payload,true);p.handleIncomingPacket('link',payload,true);});
}
const observed=name=>emitted.filter(e=>e[1]===name).map(e=>e[0]);
(async()=>{
  const a=phones[0],b=phones[7];
  await a.initiateCall(id(8),'Identical GROUP name',false,true);
  deliver(7,8,true);
  assert.deepEqual(observed('NEERNETRA_INCOMING_CALL'),[8]);
  assert.equal(emitted.find(e=>e[1]==='NEERNETRA_INCOMING_CALL')[2].isGroupCall,false);
  await b.acceptCall(id(1));deliver(8,1);
  assert.deepEqual(observed('NEERNETRA_CALL_ANSWERED'),[1]);
  await a.sendVoiceBurst(id(8),'IyFBTVIKAABC');deliver(11,8);
  await b.sendVoiceBurst(id(1),'IyFBTVIKADEF');deliver(11,1);
  assert.deepEqual(observed('NEERNETRA_VOICE_BURST'),[8,1]);
  for(let i=0;i<2;i++){
    await a.sendChatMessage('You','नमस्ते',id(8),true);deliver(2,8,true);
  }
  for(let n=2;n<=10;n++){
    const msgs=phones[n-1].getMeshChatMessages();
    assert.equal(msgs.length,n===8?2:0);
    if(n===8)assert.equal(msgs[0].text,'नमस्ते');
  }
  await a.endCall(id(8));deliver(10,8);
  assert.deepEqual(observed('NEERNETRA_CALL_ENDED'),[1,8]);
  assert.equal(wire.length,0);
  console.log('TEN_PHONE_JS_DIAL_CHAT_VOICE_EVENTS_PASSED');
})().catch(e=>{console.error(e);process.exitCode=1;});
