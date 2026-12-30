"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Database,
  MapPin,
  Battery,
  Navigation,
  ArrowRight,
  CheckCircle2,
  Trash2,
  ShieldCheck,
  Lock,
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
  sig_status?: "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG";
  sealed?: boolean;
  silence_cause?: string;
  triage_score?: number;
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
  if (!Number.isFinite(ms) || ms < 0) return "now";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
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
    osc.frequency.setValueAtTime(990, ctx.currentTime + 0.1);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.32);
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
        setFlashMsg(`${newest.accepted_count} received via ${newest.gateway_name}`);
        setTimeout(() => setFlashMsg(null), 6000);
        lastSeenBatchRef.current = newest.batch_id;
      }
    } catch {}
  };

  useEffect(() => {
    poll();
    const timer = setInterval(poll, 12000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClear = async () => {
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
      <div className="px-4 py-3 bg-[#0f172a] text-white flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-teal-500/15 border border-teal-400/25 flex items-center justify-center shrink-0">
            <Database className="w-3.5 h-3.5 text-teal-300" />
          </div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-white truncate">
            Offline Mesh Cache
          </h3>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <span className="px-2 py-0.5 rounded-full bg-white/10 text-slate-200 text-[10px] font-semibold tabular-nums">
            {entries.length}
          </span>
          {sosCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-red-500/25 text-red-200 border border-red-400/30 text-[10px] font-bold tabular-nums">
              {sosCount} SOS
            </span>
          )}
          {entries.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              aria-label="Clear cache"
              title="Clear cache"
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {flashMsg && (
        <div className="px-4 py-2 bg-emerald-600 text-white flex items-center gap-2 text-[11px] font-semibold">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>{flashMsg}</span>
        </div>
      )}

      {latestUpload && !flashMsg && (
        <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 text-[11px] text-slate-600">
          <span className="truncate">
            Last sync: <span className="font-mono font-semibold text-slate-800">{latestUpload.gateway_name}</span>
          </span>
          <span className="text-slate-400 tabular-nums shrink-0">{formatAge(latestUpload.uploaded_at_iso)} ago</span>
        </div>
      )}

      <div className="divide-y divide-slate-100 max-h-[340px] overflow-y-auto">
        {entries.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-slate-400">
            No offline cache uploads yet.
          </div>
        ) : (
          entries.map((entry) => {
            const isSos = entry.status === "SOS";
            const gwShort = String(entry.relayed_via_gateway || "").slice(-4);
            const rawPath = entry.relay_path && entry.relay_path.length > 0
              ? entry.relay_path.slice(-4)
              : [entry.device_uuid.slice(-4)];
            const dedupPath =
              gwShort && rawPath.length > 0 && rawPath[rawPath.length - 1].toLowerCase() === gwShort.toLowerCase()
                ? rawPath.slice(0, -1)
                : rawPath;
            const shortPath = gwShort ? [...dedupPath, `GW ${gwShort}`] : dedupPath;
            return (
              <div
                key={entry.device_uuid}
                className={`px-4 py-3 flex items-center justify-between gap-3 transition-colors ${
                  isSos ? "bg-red-50/40 hover:bg-red-50/70" : "hover:bg-slate-50"
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        isSos ? "bg-red-500" : "bg-teal-500"
                      }`}
                    />
                    <span className="text-xs font-bold text-slate-900 truncate">
                      {entry.name}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wide ${
                        isSos
                          ? "bg-red-100 text-red-700"
                          : entry.silence_cause === "SILENT_CLUSTER"
                          ? "bg-rose-100 text-rose-700"
                          : entry.silence_cause === "SUSPECT_SILENT"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {isSos
                        ? entry.battery_pct <= 15
                          ? "SOS Low Bat"
                          : "SOS"
                        : entry.silence_cause === "SILENT_CLUSTER"
                        ? "Silent"
                        : entry.silence_cause === "SUSPECT_SILENT"
                        ? "Suspect"
                        : "Cached"}
                    </span>
                    {entry.sig_status === "VERIFIED" ? (
                      <span
                        title="ECDSA-P256 verified"
                        className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[9px] font-bold"
                      >
                        <ShieldCheck className="w-2.5 h-2.5" />
                        Verified
                      </span>
                    ) : (
                      <span className="px-1 py-0.5 rounded bg-slate-100 text-slate-500 text-[9px] font-semibold">
                        Legacy
                      </span>
                    )}
                    {entry.sealed && (
                      <span title="Decrypted from sealed envelope" className="text-teal-600">
                        <Lock className="w-2.5 h-2.5" />
                      </span>
                    )}
                    {typeof entry.triage_score === "number" && (
                      <span className="text-[10px] font-bold text-slate-500 tabular-nums">
                        T{entry.triage_score}
                      </span>
                    )}
                    <span className="text-[10px] font-mono text-slate-400">
                      {entry.device_uuid.slice(-6)}
                    </span>
                  </div>

                  <div className="flex items-center flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                    <span className="inline-flex items-center gap-1 font-mono text-slate-600">
                      <MapPin className="w-3 h-3 text-slate-400" />
                      {entry.lat.toFixed(5)}, {entry.lng.toFixed(5)}
                    </span>
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <Battery className="w-3 h-3 text-slate-400" />
                      {entry.battery_pct}%
                    </span>
                    <span className="tabular-nums">
                      {entry.mesh_hops} {entry.mesh_hops === 1 ? "hop" : "hops"}
                    </span>
                    <span className="tabular-nums text-slate-400">
                      {formatAge(entry.captured_at_iso)} ago
                    </span>
                  </div>

                  <div className="flex items-center gap-1 text-[10px] font-mono text-slate-400">
                    {shortPath.map((node, idx) => (
                      <React.Fragment key={`${entry.device_uuid}-${idx}`}>
                        <span
                          className={
                            idx === shortPath.length - 1
                              ? "text-teal-700 font-semibold"
                              : "text-slate-500"
                          }
                        >
                          {node}
                        </span>
                        {idx < shortPath.length - 1 && (
                          <ArrowRight className="w-2.5 h-2.5 text-slate-300" />
                        )}
                      </React.Fragment>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {onFocusCoordinates && (
                    <button
                      type="button"
                      onClick={() => onFocusCoordinates(entry.lat, entry.lng)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[10px] font-semibold transition-colors cursor-pointer"
                    >
                      <Navigation className="w-3 h-3" />
                      Map
                    </button>
                  )}
                  {onDispatchRescue && (
                    <button
                      type="button"
                      onClick={() => onDispatchRescue(entry)}
                      className={`px-2.5 py-1.5 rounded-lg text-[10px] font-semibold text-white transition-colors cursor-pointer ${
                        isSos ? "bg-red-600 hover:bg-red-700" : "bg-slate-900 hover:bg-slate-800"
                      }`}
                    >
                      Dispatch
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
