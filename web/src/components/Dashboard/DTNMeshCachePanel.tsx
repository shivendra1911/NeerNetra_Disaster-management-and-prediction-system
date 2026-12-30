"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Database,
  Radio,
  MapPin,
  Battery,
  Clock,
  Navigation,
  ShieldAlert,
  ArrowRight,
  CheckCircle2,
  Trash2,
} from "lucide-react";

interface DTNCacheEntry {
  device_uuid: string;
  name: string;
  lat: number;
  lng: number;
  accuracy_radius_m: number;
  captured_at_iso: string;
  synced_at_iso: string;
  seq: number;
  status: "SOS" | "SAFE" | "HELPING";
  sos_type: string;
  battery_pct: number;
  mesh_hops: number;
  relay_path: string[];
  relayed_via_gateway: string;
  relayed_by_gateways: string[];
  is_stale_gps?: boolean;
}

interface GatewayUpload {
  batch_id: string;
  gateway_device_id: string;
  gateway_name: string;
  uploaded_at_ms: number;
  uploaded_at_iso: string;
  accepted_count: number;
  sos_count: number;
}

interface DTNMeshCachePanelProps {
  onFocusCoordinates?: (lat: number, lng: number) => void;
  onDispatchRescue?: (entry: DTNCacheEntry) => void;
}

function formatAge(iso?: string): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m ago`;
}

function playCacheChime() {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.setValueAtTime(990, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.36);
  } catch {}
}

export default function DTNMeshCachePanel({ onFocusCoordinates, onDispatchRescue }: DTNMeshCachePanelProps) {
  const [entries, setEntries] = useState<DTNCacheEntry[]>([]);
  const [uploads, setUploads] = useState<GatewayUpload[]>([]);
  const [sosCount, setSosCount] = useState<number>(0);
  const [flashMsg, setFlashMsg] = useState<string | null>(null);
  const lastSeenBatchRef = useRef<string>("");
  const didInitialLoadRef = useRef<boolean>(false);

  const poll = async () => {
    if (typeof document !== "undefined" && document.hidden) return;
    try {
      const res = await fetch("/api/mesh/sync-cache", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const nextEntries: DTNCacheEntry[] = Array.isArray(data.entries) ? data.entries : [];
      const nextUploads: GatewayUpload[] = Array.isArray(data.recent_uploads) ? data.recent_uploads : [];
      setEntries(nextEntries);
      setUploads(nextUploads);
      setSosCount(Number(data.sos_count) || 0);

      const newest = nextUploads[0];
      if (!didInitialLoadRef.current) {
        didInitialLoadRef.current = true;
        lastSeenBatchRef.current = newest?.batch_id || "";
      } else if (newest && newest.batch_id && newest.batch_id !== lastSeenBatchRef.current) {
        playCacheChime();
        setFlashMsg(
          `CACHE RECEIVED from Gateway ${newest.gateway_name} — ${newest.accepted_count} offline citizen${
            newest.accepted_count === 1 ? "" : "s"
          } (${newest.sos_count} SOS) uploaded to portal!`
        );
        setTimeout(() => setFlashMsg(null), 9000);
        lastSeenBatchRef.current = newest.batch_id;
      }
    } catch {}
  };

  useEffect(() => {
    poll();
    const timer = setInterval(poll, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClearView = async () => {
    try {
      await fetch("/api/mesh/sync-cache", { method: "DELETE" });
      setEntries([]);
      setUploads([]);
      setSosCount(0);
      setFlashMsg(null);
      lastSeenBatchRef.current = "";
    } catch {}
  };

  const latestUpload = uploads[0] || null;

  return (
    <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-4 py-3 bg-slate-900 text-slate-50 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-teal-500/20 border border-teal-400/30 flex items-center justify-center">
            <Database className="w-4 h-4 text-teal-300" />
          </div>
          <div>
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-white">
              DTN Mesh Data-Mule Cache (24h Offline Retention)
            </h3>
            <p className="text-[11px] text-slate-300">
              Offline phones relay cached locations node-to-node until any 4th gateway phone gets internet
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-wider">
          <span className="px-2 py-1 rounded-full bg-teal-500/15 text-teal-200 border border-teal-400/30">
            {entries.length} Cached
          </span>
          {sosCount > 0 && (
            <span className="px-2 py-1 rounded-full bg-red-500/25 text-red-200 border border-red-400/40">
              {sosCount} SOS Priority
            </span>
          )}
          {entries.length > 0 && (
            <button
              type="button"
              onClick={handleClearView}
              title="Clear cached demo entries"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-slate-700 hover:bg-slate-600 text-slate-200 border border-slate-500"
            >
              <Trash2 className="w-3 h-3" />
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Instant Arrival Flash Alert when 4th Online Phone Uploads */}
      {flashMsg && (
        <div className="px-4 py-3 bg-emerald-600 text-white flex items-center gap-2.5 text-xs font-extrabold tracking-wide animate-pulse">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{flashMsg}</span>
        </div>
      )}

      {/* Latest Gateway Upload Banner */}
      {latestUpload && (
        <div className="px-4 py-2.5 bg-teal-50 border-b border-teal-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-teal-900">
          <div className="flex items-center gap-2 font-semibold">
            <Radio className="w-3.5 h-3.5 text-teal-600" />
            <span>
              Cache Received via Gateway <span className="font-mono font-bold">{latestUpload.gateway_name}</span> —{" "}
              <span className="font-extrabold">{latestUpload.accepted_count}</span> offline citizen
              {latestUpload.accepted_count === 1 ? "" : "s"} ({latestUpload.sos_count} SOS){" "}
              <span className="text-teal-700">{formatAge(latestUpload.uploaded_at_iso)}</span>
            </span>
          </div>
          <span className="font-mono text-[10px] text-teal-700">Batch {latestUpload.batch_id.slice(-10)}</span>
        </div>
      )}

      <div className="p-4">
        {entries.length === 0 ? (
          <div className="text-center py-6 border border-dashed border-slate-200 rounded-xl bg-slate-50 space-y-2">
            <Database className="w-6 h-6 text-slate-400 mx-auto" />
            <p className="text-xs font-bold text-slate-700">Waiting for Gateway Phone Cache Upload...</p>
            <div className="flex flex-wrap items-center justify-center gap-1.5 text-[10px] font-bold text-slate-600">
              <span className="px-2 py-0.5 rounded-full bg-white border border-slate-200">1. Phones 1–3 Airplane Mode</span>
              <ArrowRight className="w-3 h-3 text-slate-400" />
              <span className="px-2 py-0.5 rounded-full bg-white border border-slate-200">2. Tap Simulate Flood Cache</span>
              <ArrowRight className="w-3 h-3 text-slate-400" />
              <span className="px-2 py-0.5 rounded-full bg-white border border-slate-200">3. Bring Phone 4 (Online)</span>
              <ArrowRight className="w-3 h-3 text-slate-400" />
              <span className="px-2 py-0.5 rounded-full bg-teal-50 text-teal-800 border border-teal-200">4. Appears Here Instantly</span>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5 max-h-[380px] overflow-y-auto pr-1">
            {entries.map((entry) => {
              const isSos = entry.status === "SOS";
              const isSim = String(entry.sos_type || "").toUpperCase().includes("SIM_FLOOD");
              const pathLabel = [...(entry.relay_path || [entry.device_uuid.slice(-4)]), `GW ${entry.relayed_via_gateway.slice(-4)}`];
              return (
                <div
                  key={entry.device_uuid}
                  className={`rounded-xl border p-3 transition-colors ${
                    isSos ? "bg-red-50/70 border-red-200" : "bg-slate-50 border-slate-200"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wider border ${
                            isSos
                              ? "bg-red-600 text-white border-red-700"
                              : "bg-amber-100 text-amber-900 border-amber-300"
                          }`}
                        >
                          {isSos && <ShieldAlert className="w-3 h-3" />}
                          {isSos ? "SOS • CACHED" : "LAST KNOWN (Cached)"}
                        </span>
                        <span className="text-xs font-extrabold text-slate-900">{entry.name}</span>
                        <span className="text-[10px] font-mono text-slate-500">{entry.device_uuid}</span>
                        <span className="text-[10px] font-mono text-slate-500">seq#{entry.seq}</span>
                        {isSim && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">
                            SIM FLOOD
                          </span>
                        )}
                        {entry.is_stale_gps && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                            Last Known GPS
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600">
                        <span className="inline-flex items-center gap-1 font-mono">
                          <MapPin className="w-3 h-3 text-slate-500" />
                          {entry.lat.toFixed(5)}, {entry.lng.toFixed(5)} (±{Math.round(entry.accuracy_radius_m)}m)
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Battery className="w-3 h-3 text-slate-500" />
                          {entry.battery_pct}%
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-3 h-3 text-slate-500" />
                          Captured {formatAge(entry.captured_at_iso)} • Uploaded {formatAge(entry.synced_at_iso)}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[10px] font-mono text-teal-800">
                        <span className="font-sans font-bold text-slate-500 mr-0.5">
                          {entry.mesh_hops} hop{entry.mesh_hops === 1 ? "" : "s"}:
                        </span>
                        {pathLabel.map((node, idx) => (
                          <React.Fragment key={`${entry.device_uuid}-${idx}`}>
                            <span
                              className={`px-1.5 py-0.5 rounded border ${
                                idx === pathLabel.length - 1
                                  ? "bg-teal-600 text-white border-teal-700 font-bold"
                                  : "bg-white text-slate-700 border-slate-300"
                              }`}
                            >
                              {node}
                            </span>
                            {idx < pathLabel.length - 1 && <ArrowRight className="w-2.5 h-2.5 text-slate-400" />}
                          </React.Fragment>
                        ))}
                        {entry.relayed_by_gateways.length > 1 && (
                          <span className="ml-1 text-[10px] font-sans text-slate-500">
                            (+{entry.relayed_by_gateways.length - 1} other gateway{entry.relayed_by_gateways.length > 2 ? "s" : ""})
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {onFocusCoordinates && (
                        <button
                          type="button"
                          onClick={() => onFocusCoordinates(entry.lat, entry.lng)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[10px] font-bold"
                        >
                          <Navigation className="w-3 h-3" />
                          Focus Map
                        </button>
                      )}
                      {onDispatchRescue && (
                        <button
                          type="button"
                          onClick={() => onDispatchRescue(entry)}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[10px] font-bold ${
                            isSos
                              ? "bg-red-600 hover:bg-red-700 text-white"
                              : "bg-teal-600 hover:bg-teal-700 text-white"
                          }`}
                        >
                          Dispatch
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
