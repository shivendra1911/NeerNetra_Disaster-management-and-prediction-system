import {NextResponse} from 'next/server';
import {loadLandslideState,saveLandslideState} from '@/lib/sentinelStateStore';
import {live,vote,sectors,WINDOW,RADIUS} from '@/lib/tremor';
import {isCountableActiveDevice,isValidGps,haversineMeters} from '@/lib/sentinelState';
import {supabase} from '@/lib/supabase';

export const dynamic='force-dynamic';

// Count fresh check-ins once per phone. BLE and portal IDs can overlap,
// so take the largest observed count instead of adding both populations.
async function nearby(now:number){
  try{
    const {data,error}=await supabase.from('sos_alerts').select('device_id,lat,lng,created_at')
      .eq('sos_type','CHECKIN').gte('created_at',new Date(now-WINDOW).toISOString())
      .order('created_at',{ascending:false}).limit(1000).abortSignal(AbortSignal.timeout(1800));
    if(!error&&data)return data;
  }catch{}
  return [];
}
export async function POST(req:Request){
  const body=await req.json().catch(()=>null);
  const inputs=Array.isArray(body?.reports)?body.reports:[body];
  const now=Date.now();
  if(!inputs.length||inputs.length>64||inputs.some((x:any)=>!vote(x,now)))
    return NextResponse.json({error:'Expected current Android sensor observations and active counts'},{status:422});
  try{
    const checkins=await nearby(now);
    const rows=inputs.map((x:any)=>{
      const r=vote(x,now)!;
      const ids=new Set<string>(),seen=new Set<string>();
      for(const c of checkins){
        const id=String(c.device_id||'').toLowerCase();
        if(seen.has(id)||!isCountableActiveDevice(id)||!isValidGps(c.lat,c.lng)||Date.parse(c.created_at)>now)continue;
        seen.add(id);
        if(haversineMeters(c.lat,c.lng,r.lat,r.lng)<=RADIUS)ids.add(id);
      }
      r.total_active_phones=Math.max(ids.size,r.total_active_phones!);
      return r;
    });
    for(let i=0;i<4;i++){
      const state=await loadLandslideState(),at=Date.now();
      const existing=live(state.reports,at);
      const union=live([...existing,...rows],at);
      // A retry from another gateway cannot refresh the sample time or add a vote.
      const changed=union.length!==existing.length||union.some((r,j)=>r.row_ms!==existing[j].row_ms||r.device_id!==existing[j].device_id);
      state.reports=union;
      if(changed&&!await saveLandslideState(state))continue;
      const group=sectors(union,at).find(g=>g.reporting_devices.includes(rows[0].device_id));
      return NextResponse.json({success:true,changed,window_ms:WINDOW,...group});
    }
  }catch{}
  return NextResponse.json({error:'Tremor storage unavailable. Retry the original sample.'},{status:503});
}
