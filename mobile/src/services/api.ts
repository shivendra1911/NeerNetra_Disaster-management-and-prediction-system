import { getReadableLocationName } from "./locationService";
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { ZonePrediction, SOSPayload } from '../types';
import { getOfflineSOSQueue, acknowledgeQueued, saveSOSToOfflineQueue } from './offlineStorage';

export const getDeviceModelName = (): string => {
  if (Platform.OS === 'android') {
    const brand = (Platform.constants as any)?.Brand || '';
    const model = (Platform.constants as any)?.Model || '';
    const formattedBrand = brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : '';
    const full = `${formattedBrand} ${model}`.trim();
    return full || 'Android Device';
  } else if (Platform.OS === 'ios') {
    return 'iPhone';
  }
  return 'Mobile Device';
};

// Never fan out precise locations to development hosts or unrelated deployments.
const workingBaseUrl = 'https://data-sih-three.vercel.app';

const requestWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs = 4000): Promise<Response> => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(id);
    return res;
  } catch (err) {
    clearTimeout(id);
    throw err;
  }
};

const apiFetch = async (endpoint: string, options: RequestInit = {}): Promise<Response> => {
  return requestWithTimeout(workingBaseUrl+endpoint,options,10000);
};

// All cloud reads/writes go through the live HTTPS Vercel API (Firestore-backed).
const SUPABASE_REST_URL = '';
const SUPABASE_ANON_KEY = '';

export const fetchCurrentPrediction = async (
  zoneId: string = 'local_sector',
  lat?: number,
  lng?: number
): Promise<ZonePrediction|null> => {
  // Resolve real readable locality name based on citizen GPS
  let resolvedName = 'Live Sector';
  if (lat && lng) {
    try {
      resolvedName = await getReadableLocationName(lat, lng);
    } catch {
      resolvedName = `${lat.toFixed(3)}°N, ${lng.toFixed(3)}°E`;
    }
  }

  // 1. Direct Cloud Query to Supabase (skipped when unconfigured / defunct)
  if (SUPABASE_REST_URL && SUPABASE_ANON_KEY) try {
    const cloudRes = await requestWithTimeout(
      `${SUPABASE_REST_URL}/sos_alerts?device_id=eq.ADMIN_SIREN_DISPATCH&order=created_at.desc&limit=1`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        },
      },
      3000
    );

    if (cloudRes.ok) {
      const records = await cloudRes.json();
      if (Array.isArray(records) && records.length > 0) {
        const top = records[0];
        const sirenAge = Date.now() - new Date(top.created_at).getTime();
        
        // If an active siren was issued recently (< 10 minutes)
        if (top.status === 'ACTIVE_SIREN' && sirenAge < 10 * 60 * 1000) {
          let notes: any = {};
          try {
            notes = JSON.parse(top.notes);
          } catch {
            notes = { message: top.notes };
          }

          const risk=notes.flood_pct;
          // Only display a numeric estimate supplied for the current sector.
          if (notes.zone_id===zoneId && Number.isFinite(risk) && risk>=0 && risk<=100 && sirenAge>=0) {
            return {
              zone_id: notes.zone_id,
              zone_name: resolvedName,
              flood_probability_percent: risk,
              alert_color: 'RED',
              primary_trigger: notes.message || 'Civil Defense Emergency Siren Dispatched',
              last_updated: top.created_at,
            };
          }
        }
      }

      return null;
    }
  } catch (cloudErr) {
    console.debug('[API Service] Supabase Cloud check fallback:', cloudErr);
  }

  throw Error("No current flood feed");
};

// A generic 2xx, an HTML login screen or an old memory-only API cannot retire a report.
async function submitReport(item:SOSPayload) {
  const response=await apiFetch('/api/sos/trigger',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...item,name:getDeviceModelName()})
  });
  if(!response.ok)return response.status===400 || response.status===422 ? 'invalid' : 'retry';
  const body=await response.json();
  const event=body?.event;
  const matched=body?.persisted===true && body.success===true && !!body.message_id &&
    event?.id===body.message_id && event.device_uuid===item.device_uuid &&
    event.status===item.status && (!item.sos_type || event.sos_type===item.sos_type) &&
    event.lat===item.lat && event.lng===item.lng &&
    Date.parse(event.created_at)===Date.parse(item.timestamp||'');
  return matched?'saved':'retry';
}

export const sendSOSPayload = async (payload:SOSPayload):Promise<{success:boolean;message:string}>=>{
  const item={...payload,timestamp:payload.timestamp||new Date().toISOString()};
  let queued=false;
  try{await saveSOSToOfflineQueue(item);queued=true;}catch{}
  try{
    if(await submitReport(item)==='saved'){
      await acknowledgeQueued(item).catch(()=>{});
      return {success:true,message:'Stored on the portal. Responder confirmation pending.'};
    }
  }catch{}
  return {success:false,message:queued?'Saved on this phone. Portal receipt pending.':'Local backup failed. Delivery unconfirmed.'};
};

let flushing:Promise<number>|null=null;
export function flushOfflineSOSQueue(){
  if(!flushing)flushing=drainQueue().finally(()=>{flushing=null;});
  return flushing;
}
async function drainQueue():Promise<number>{
  let count=0;
  for(const item of await getOfflineSOSQueue()){
    // Preserve expired/unlocated reports for review. Never repost them as fresh events.
    const age=Date.now()-Date.parse(item.timestamp||'');
    if(!Number.isFinite(age) || age>=86400000 || age< -600000 || (!item.lat&&!item.lng))continue;
    try{
      const result=await submitReport(item);
      if(result==='retry')break;
      if(result==='invalid')continue;
      await acknowledgeQueued(item);
      count++;
    }catch{break;}
  }
  return count;
}

export const updateSafetyStatus = async (deviceUuid: string, status: 'SAFE' | 'DANGER' | 'UNKNOWN'): Promise<boolean> => {
  try {
    const response = await apiFetch('/api/safety/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_uuid: deviceUuid, status }),
    });
    return response.ok;
  } catch (error) {
    console.warn('[API Service] Failed to update safety status:', error);
    return false;
  }
};

export interface NearbyCitizen {
  id: string;
  name: string;
  phone: string;
  lat: number;
  lng: number;
  distance_meters: number;
  battery_level: number;
  safety_status: 'SAFE' | 'DANGER' | 'HELPING' | 'UNKNOWN';
  status: string;
  location_name: string;
  last_synced_at?: string;
  hop_count?: number;
  next_hop?: string;
}

export const fetchNearbyCitizens = async (lat?: number, lng?: number): Promise<NearbyCitizen[]> => {
  try {
    let endpoint = '/api/citizens/nearby';
    if (lat !== undefined && lng !== undefined) {
      endpoint += `?lat=${lat}&lng=${lng}`;
    }
    const response = await apiFetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const data = await response.json();
    if (data.citizens && data.citizens.length > 0) {
      return data.citizens;
    }
  } catch {}

  // Resilient fallback to /api/citizen/locations
  try {
    const fallbackResponse = await apiFetch('/api/citizen/locations', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const fbData = await fallbackResponse.json();
    return (fbData.citizens || []).map((c: any) => ({
      id: c.id || c.device_uuid,
      name: c.name || "Citizen Node",
      phone: c.phone || "",
      lat: c.lat,
      lng: c.lng,
      distance_meters: c.distance_meters ?? (c.mesh_hops ? c.mesh_hops * 200 : 45),
      battery_level: c.battery_pct ?? c.battery_level ?? 85,
      safety_status: c.status === "SOS" ? "DANGER" : (c.status === "HELPING" ? "HELPING" : "SAFE"),
      status: c.status || "SAFE",
      location_name: c.location_name || (c.mesh_hops > 1 ? `Multi-Hop Relay (${c.mesh_hops} hops)` : "Direct Mesh Range"),
      hop_count: c.mesh_hops || 0,
      next_hop: c.next_hop || null,
    }));
  } catch {
    return [];
  }
};

export interface OfficialNotification {
  id: string;
  title: string;
  summary: string;
  full_text: string;
  source: string;
  source_type: 'NATIONAL_CALAMITY' | 'LOCAL_GOVT' | 'LOCAL_NEWS';
  severity: 'CRITICAL' | 'WARNING' | 'ADVISORY' | 'INFO';
  ref_code: string;
  timestamp: string;
  contact_hotline?: string;
  action_advice?: string;
  verified: boolean;
}

export interface GovernmentGuidelinesResponse {
  total: number;
  last_updated: string;
  disaster_zone: string;
  active_emergency_level: string;
  guidelines: OfficialNotification[];
}

export const fetchOfficialGuidelines = async (lat?: number, lng?: number): Promise<OfficialNotification[]> => {
  // 1. Direct Cloud Query to Supabase (skipped when unconfigured / defunct)
  if (SUPABASE_REST_URL && SUPABASE_ANON_KEY) try {
    const res = await requestWithTimeout(
      `${SUPABASE_REST_URL}/sos_alerts?device_id=eq.GOVT_DIRECTIVE&order=created_at.desc&limit=25`,
      {
        method: 'GET',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        },
      },
      3500
    );
    if (res.ok) {
      const cloudData = await res.json();
      if (Array.isArray(cloudData)) {
        const cloudDirectives: OfficialNotification[] = cloudData.map((cd: any) => {
          let note: any = {};
          try {
            note = cd.notes ? JSON.parse(cd.notes) : {};
          } catch {
            note = { title: 'Emergency Directive', action: cd.notes };
          }
          return {
            id: cd.id ? String(cd.id) : ('dir-' + Date.now()),
            title: note.title || 'CIVIL EMERGENCY DIRECTIVE',
            source: note.source || 'NDRF / SDMA Disaster Management Cell',
            organization: note.source || 'NDRF / SDMA Disaster Management Cell',
            summary: note.action || 'High-ground ascent ordered for all citizens in affected sector.',
            full_text: note.action || 'High-ground ascent ordered for all citizens in affected sector.',
            body: note.action || 'High-ground ascent ordered for all citizens in affected sector.',
            source_type: note.category === 'LOCAL_NEWS' ? 'LOCAL_NEWS' : (note.priority === 'HIGH' ? 'NATIONAL_CALAMITY' : 'LOCAL_GOVT'),
            severity: note.priority === 'HIGH' ? 'CRITICAL' : 'WARNING',
            ref_code: 'DIR-GOVT-' + (cd.id ? String(cd.id).slice(0, 6).toUpperCase() : '01'),
            timestamp: cd.created_at || new Date().toISOString(),
            contact_hotline: '1078',
            action_advice: note.action || 'Follow designated emergency instructions.',
            verified: true,
          };
        });

        if (cloudDirectives.length > 0) {
          await AsyncStorage.setItem('@neernetra_official_guidelines_v1', JSON.stringify(cloudDirectives));
          return cloudDirectives;
        } else {
          // Explicitly clear stale cache when cloud has 0 active directives
          await AsyncStorage.removeItem('@neernetra_official_guidelines_v1');
          return [];
        }
      }
    }
  } catch (cloudErr) {
    console.debug('[API Service] Supabase guidelines fallback error:', cloudErr);
  }

  // 2. Gateway API check (local server)
  try {
    let endpoint = '/api/guidelines/official';
    if (lat !== undefined && lng !== undefined) {
      endpoint += `?lat=${lat}&lng=${lng}`;
    }
    const response = await apiFetch(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const data: GovernmentGuidelinesResponse = await response.json();
    if (data && data.guidelines && data.guidelines.length > 0) {
      await AsyncStorage.setItem('@neernetra_official_guidelines_v1', JSON.stringify(data.guidelines));
      return data.guidelines;
    }
  } catch {}

  // 3. Cached directives from previous session
  try {
    const cached = await AsyncStorage.getItem('@neernetra_official_guidelines_v1');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {}

  // 4. Return empty array if no official directives are active (Zero Fake Data)
  return [];
};


export interface TelemetryStreamPayload {
  device_uuid: string;
  lat: number;
  lng: number;
  altitude?: number | null;
  accuracy?: number | null;
  speed?: number | null;
  phone_model?: string;
  status: string;
  sos_type?: string;
  timestamp: string;
}

export const sendHighFrequencyTelemetry = async (payload: TelemetryStreamPayload): Promise<void> => {
  try {
    await apiFetch('/api/citizen/telemetry-stream',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)
    });
  } catch (err) {
    console.debug('[API] Telemetry stream push error:', err);
  }
};
