"use client";
import React, { useEffect, useState } from 'react';

export interface LandslideSector {
  sector_id: string;
  sector_name: string;
  lat: number;
  lng: number;
  total_active_phones: number;
  quorum_threshold: number;
  status: "MONITORING" | "PENDING_QUORUM" | "QUORUM_REACHED" | "RESOLVED_SAFE";
  reporting_devices: string[];
  first_detected_at?: string;
  last_report_at?: string;
  latest_tremor_g: number;
  latest_frequency_hz:number|null;
  next_expiry:number;
  confirmed_at?: string;
  reporting_count: number;
  consensus_ratio_percent: number;
  has_active_directive?: boolean;
}

interface LandslideConsensusPanelProps {
  onFocusCoordinates?: (lat: number, lng: number) => void;
  onShowToast?: (message: string) => void;
}

export default function LandslideConsensusPanel({onFocusCoordinates}:LandslideConsensusPanelProps) {
  const [sectors,setSectors]=useState<LandslideSector[]>([]);
  const [status,setStatus]=useState('Connecting…');
  useEffect(()=>{
    let mounted=true,t:ReturnType<typeof setTimeout>;
    async function refresh(){
      try{
        const r=await fetch('/api/landslide/active-sectors',{cache:'no-store',signal:AbortSignal.timeout(7000)});
        if(!r.ok)throw Error();
        const data=await r.json();
        if(mounted){
          setSectors(data.sectors);
          setStatus('Updated '+new Date(data.server_ms).toLocaleTimeString());
        }
      }catch{
        if(mounted){setSectors([]);setStatus('Feed unavailable · retrying');}
      }
      if(mounted)t=setTimeout(refresh,5000);
    }
    refresh();
    return ()=>{mounted=false;clearTimeout(t);};
  },[]);
  return <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 text-slate-800">
    <header><h3 className="text-base font-bold text-slate-900">Ground motion · review queue</h3>
      <p className="text-xs text-slate-500">{status}</p></header>
    <p className="text-xs leading-5">One vote per device within 60 seconds and 2.5 km of the first report.
      Review at one third of estimated active phones, rounded up, with a minimum of two.
      Phone motion alone cannot confirm a landslide. No automatic siren.</p>
    {!sectors.length&&status.startsWith('Updated')&&<p className="text-sm">No current reports.</p>}
    {sectors.map(s=><article key={s.sector_id} className="rounded-xl bg-slate-50 p-3 space-y-1">
      <p className="text-xs font-bold text-amber-800">{s.status==='QUORUM_REACHED'?'REVIEW REQUIRED':'COLLECTING REPORTS'}</p>
      <p className="font-bold">{s.reporting_count} of {s.total_active_phones} estimated active phones · need {s.quorum_threshold}</p>
      <p className="text-xs">Peak {s.latest_tremor_g.toFixed(3)} g · next expiry {new Date(s.next_expiry).toLocaleTimeString()}</p>
      <button className="text-sm font-semibold text-blue-700" onClick={()=>onFocusCoordinates?.(s.lat,s.lng)}>{s.sector_name} ↗</button>
    </article>)}
  </section>;
}
