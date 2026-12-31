import {computeLandslideThreshold, haversineMeters, isCountableActiveDevice, isValidGps} from './sentinelState';
import type {PersistedLandslideReport as Vote} from './sentinelStateStore';

export const WINDOW=60000;
export const RADIUS=2500;
export function vote(input:any,now:number):Vote|null {
  if(!input||typeof input.device_id!=='string'||input.simulated||input.simulate||input.forceQuorum||input.force_quorum)return null;
  const device_id=input.device_id.toLowerCase();
  const {lat,lng,tremor_g,duration_s,total_active_phones}=input;
  const at=typeof input.timestamp==='string'?Date.parse(input.timestamp):input.timestamp;
  if(!/^dev_[0-9a-z_-]{4,60}$/.test(device_id)||device_id==='dev_0000000000'||!isCountableActiveDevice(device_id)||
    !Number.isFinite(lat)||!Number.isFinite(lng)||!isValidGps(lat,lng)||
    !Number.isSafeInteger(at)||at<=now-WINDOW||at>now+5000||
    !Number.isFinite(tremor_g)||tremor_g<0.08||tremor_g>0.45||
    !Number.isFinite(duration_s)||duration_s<30||duration_s>180||
    !Number.isInteger(total_active_phones)||total_active_phones<1||total_active_phones>100000)return null;
  return {device_id,lat,lng,tremor_g,duration_s,total_active_phones,row_ms:at,
    timestamp:new Date(at).toISOString(),sector_id:'t_'+at+'_'+device_id,frequency_hz:0};
}

export function live(rows:Vote[],now:number){
  const seen=new Map<string,Vote>();
  for(const row of rows){
    const r=vote(row,now);
    if(r&&(!seen.has(r.device_id)||seen.get(r.device_id)!.row_ms<r.row_ms))seen.set(r.device_id,r);
  }
  return [...seen.values()].sort((a,b)=>a.row_ms-b.row_ms||(a.device_id<b.device_id?-1:1));
}

export function sectors(rows:Vote[],now:number) {
  const groups:Vote[][]=[];
  for(const row of live(rows,now)){
    let best:Vote[]|undefined, distance=Infinity;
    for(const group of groups){
      const anchor=group[0];
      const d=haversineMeters(anchor.lat,anchor.lng,row.lat,row.lng);
      if(d<=RADIUS&&d<distance){best=group;distance=d;}
    }
    if(best)best.push(row);else groups.push([row]);
  }
  return groups.map(g=>{
    const {lat,lng,sector_id}=g[0],count=g.length;
    const n=Math.max(count,...g.map(r=>r.total_active_phones!));
    const threshold=computeLandslideThreshold(n);
    return {sector_id,lat,lng,sector_name:'Area '+lat.toFixed(3)+', '+lng.toFixed(3),
      total_active_phones:n,quorum_threshold:threshold,reporting_count:count,
      reporting_devices:g.map(r=>r.device_id),latest_tremor_g:Math.max(...g.map(r=>r.tremor_g)),
      latest_frequency_hz:null,first_detected_at:g[0].timestamp,last_report_at:g[count-1].timestamp,
      next_expiry:g[0].row_ms+WINDOW,consensus_ratio_percent:Math.round(1000*count/n)/10,
      status:count>=threshold?'QUORUM_REACHED':'PENDING_QUORUM',has_active_directive:false};
  });
}
