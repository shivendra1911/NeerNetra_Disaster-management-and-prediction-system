import AsyncStorage from '@react-native-async-storage/async-storage';
import type { SOSPayload } from '../types';
const QUEUE_KEY='@neernetra_sos_queue_v1';
let pending:Promise<void>=Promise.resolve();

function serialize<T>(job:()=>Promise<T>):Promise<T> {
  const result=pending.then(job);
  pending=result.then(()=>{},()=>{});
  return result;
}
function key(r:SOSPayload) {
  return JSON.stringify([r.device_uuid,r.timestamp,r.status,r.sos_type,r.lat,r.lng,r.notes]);
}
async function read():Promise<SOSPayload[]> {
  const raw=await AsyncStorage.getItem(QUEUE_KEY);
  if(!raw)return [];
  const rows=JSON.parse(raw);
  if(!Array.isArray(rows))throw Error('Unexpected local queue format');
  const unique=new Map<string,SOSPayload>();
  for(const row of rows)unique.set(key(row),row);
  return [...unique.values()];
}
export function saveSOSToOfflineQueue(payload:SOSPayload) {
  const row={...payload,timestamp:payload.timestamp||new Date().toISOString()};
  return serialize(async()=>{
    const rows=await read();
    if(rows.some(r=>key(r)===key(row)))return;
    await AsyncStorage.setItem(QUEUE_KEY,JSON.stringify([...rows,row]));
  });
}
export function getOfflineSOSQueue(){return serialize(read);}
export function acknowledgeQueued(item:SOSPayload) {
  return serialize(async()=>{
    const rows=await read(),remaining=rows.filter(r=>key(r)!==key(item));
    if(rows.length!==remaining.length)await AsyncStorage.setItem(QUEUE_KEY,JSON.stringify(remaining));
  });
}
