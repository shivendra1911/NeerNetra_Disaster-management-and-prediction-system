"use client";

import React, { useEffect, useState } from "react";
import {
  ShieldCheck,
  Radio,
  MapPin,
  Battery,
  CheckCircle2,
  Navigation,
  Activity,
  RotateCcw,
} from "lucide-react";

export interface SilentVictimRow {
  victim_id: string;
  victim_name: string;
  cause: "BATTERY_DEAD" | "LEFT_RANGE" | "SUSPECT_SILENT" | "SILENT_CLUSTER";
  lat: number;
  lng: number;
  area_name: string;
  last_bat: number;
  last_rssi_dbm: number;
  phi: number;
  shock_corroborated: boolean;
  confidence: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  victim_sig_status: string;
  witness_sig_status: string;
  sealed_origin: boolean;
  witnesses: string[];
  triage_score: number;
  resolution: string;
  simulated: boolean;
}

export interface SurvivalClusterRow {
  cluster_id: string;
  area_name: string;
  lat: number;
  lng: number;
  cause: "SILENT_CLUSTER" | "SUSPECT_SILENT" | "BATTERY_DEAD" | "LEFT_RANGE";
  confidence: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  vanished_count: number;
  shock_corroborated: boolean;
  witness_count: number;
  triage_score: number;
  all_verified: boolean;
  sealed_count: number;
  simulated: boolean;
  dispatched_at?: string;
  detected_ms: number;
  victims: SilentVictimRow[];
}

interface SurvivalLedgerPanelProps {
  activeZoneCenter?: [number, number];
  activeZoneName?: string;
  onDispatchTeam?: (clusterId: string) => void;
  onFocusCoordinates?: (lat: number, lng: number) => void;
  onShowToast?: (msg: string) => void;
}

const CAUSE_META: Record<string, { label: string; cls: string }> = {
  SILENT_CLUSTER: { label: "Silent Cluster", cls: "bg-red-100 text-red-700 border-red-200" },
  SUSPECT_SILENT: { label: "Suspect Silent", cls: "bg-amber-100 text-amber-800 border-amber-200" },
  BATTERY_DEAD: { label: "Low Battery", cls: "bg-slate-100 text-slate-600 border-slate-200" },
  LEFT_RANGE: { label: "Left Range", cls: "bg-slate-100 text-slate-500 border-slate-200" },
};

export default function SurvivalLedgerPanel({
  activeZoneCenter,
  activeZoneName,
  onDispatchTeam,
  onFocusCoordinates,
  onShowToast,
}: SurvivalLedgerPanelProps) {
  const [clusters, setClusters] = useState<SurvivalClusterRow[]>([]);
  const [summary, setSummary] = useState({ cluster_count: 0, suspect_count: 0, total_missing: 0 });
  const [unavailable, setUnavailable] = useState(false);
  const [simulating, setSimulating] = useState(false);

  const poll = async () => {
    if (typeof document !== "undefined" && document.hidden) return;
    try {
      const res = await fetch("/api/survival/active-clusters", { cache: "no-store" });
      if (!res.ok) { setUnavailable(true); return; }
      const data = await res.json();
      setUnavailable(false);
      setClusters(Array.isArray(data.clusters) ? data.clusters : []);
      setSummary({
        cluster_count: Number(data.cluster_count) || 0,
        suspect_count: Number(data.suspect_count) || 0,
        total_missing: Number(data.total_missing) || 0,
      });
    } catch { setUnavailable(true); }
  };

  useEffect(() => {
    poll();
    const timer = setInterval(poll, 12000);
    return () => clearInterval(timer);
  }, []);

  const handleSimulate = async () => {
    const lat = activeZoneCenter?.[0];
    const lng = activeZoneCenter?.[1];
    if (!lat || !lng) {
      onShowToast?.("Select a valid zone with GPS coordinates first.");
      return;
    }
    setSimulating(true);
    try {
      const res = await fetch("/api/survival/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ simulate: true, lat, lng, count: 3 }),
      });
      if (res.ok) {
        onShowToast?.(`Simulated 3 ECDSA-signed silent nodes in ${activeZoneName || "zone"}.`);
        await poll();
      } else onShowToast?.("Drills require a local development server without Firestore.");
    } finally {
      setSimulating(false);
    }
  };

  const handleAction = async (clusterId: string, action: "DISPATCH" | "RESCUED" | "DISMISSED") => {
    try {
      const res = await fetch("/api/survival/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cluster_id: clusterId, action }),
      });
      if (res.ok) {
        if (action === "DISPATCH") onDispatchTeam?.(clusterId);
        else onShowToast?.(`Cluster marked ${action.toLowerCase()}.`);
        await poll();
      } else onShowToast?.("Update failed. Refresh and retry.");
    } catch { onShowToast?.("Update unconfirmed. Check connection."); }
  };

  const handleReset = async () => {
    try {
      const res = await fetch("/api/survival/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "RESET_ALL" }),
      });
      if (!res.ok) { onShowToast?.("Reset failed. Refresh and retry."); return; }
      setClusters([]);
      setSummary({ cluster_count: 0, suspect_count: 0, total_missing: 0 });
    } catch {}
  };

  return (
    <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-4 py-3 bg-[#0f172a] text-white flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-amber-500/15 border border-amber-400/25 flex items-center justify-center shrink-0">
            <Radio className="w-3.5 h-3.5 text-amber-300" />
          </div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-white truncate">
            Gone-Silent Ledger
          </h3>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {summary.cluster_count > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-red-500/25 text-red-200 border border-red-400/30 text-[10px] font-bold tabular-nums">
              {summary.cluster_count} Cluster
            </span>
          )}
          <span className="px-2 py-0.5 rounded-full bg-white/10 text-slate-200 text-[10px] font-semibold tabular-nums">
            {summary.total_missing} Missing
          </span>
          {clusters.length > 0 && (
            <button
              type="button"
              onClick={handleReset}
              aria-label="Reset ledger"
              title="Reset ledger"
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700">
          <ShieldCheck className="w-3.5 h-3.5" />
          {unavailable ? "Updates unavailable. Last known data only." : "Signed witness reports"}
        </span>
        {process.env.NODE_ENV === "development" && <button
          type="button"
          onClick={handleSimulate}
          disabled={simulating}
          className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[10px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
        >
          {simulating ? "..." : "Local drill"}
        </button>}
      </div>

      <div className="divide-y divide-slate-100 max-h-[360px] overflow-y-auto">
        {clusters.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-slate-400">
            {unavailable ? "Cannot confirm current reports." : "No active silence reports."}
          </div>
        ) : (
          clusters.map((c) => {
            const meta = CAUSE_META[c.cause] || CAUSE_META.SUSPECT_SILENT;
            const isCluster = c.cause === "SILENT_CLUSTER";
            const avgBat = Math.round(
              c.victims.reduce((s, v) => s + (v.last_bat || 0), 0) / Math.max(1, c.victims.length)
            );
            return (
              <div
                key={c.cluster_id}
                className={`px-4 py-3 space-y-2 ${isCluster ? "bg-red-50/40" : "bg-white"}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold uppercase tracking-wide ${meta.cls}`}>
                        {meta.label}
                      </span>
                      <span className="text-[11px] font-bold text-slate-900 tabular-nums">
                        {c.vanished_count} {c.vanished_count === 1 ? "node" : "nodes"}
                      </span>
                      {c.shock_corroborated && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[9px] font-bold">
                          <Activity className="w-2.5 h-2.5" />
                          Shock
                        </span>
                      )}
                      {c.all_verified && (
                        <span className="inline-flex items-center gap-0.5 text-[9px] font-bold text-emerald-700">
                          <ShieldCheck className="w-3 h-3" />
                          Verified
                        </span>
                      )}
                      {c.simulated && (
                        <span className="px-1 py-0.5 rounded bg-slate-200 text-slate-600 text-[9px] font-semibold">
                          Demo
                        </span>
                      )}
                    </div>

                    <div className="text-xs font-semibold text-slate-800 truncate">
                      {c.area_name}
                    </div>

                    <div className="flex items-center flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
                      <span className="inline-flex items-center gap-1 font-mono">
                        <MapPin className="w-3 h-3 text-slate-400" />
                        {c.lat.toFixed(5)}, {c.lng.toFixed(5)}
                      </span>
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Battery className="w-3 h-3 text-slate-400" />
                        ~{avgBat}%
                      </span>
                      <span className="tabular-nums">
                        {c.witness_count} {c.witness_count === 1 ? "witness" : "witnesses"}
                      </span>
                      <span className="font-semibold text-slate-700 tabular-nums">
                        Triage {c.triage_score}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {onFocusCoordinates && (
                    <button
                      type="button"
                      onClick={() => onFocusCoordinates(c.lat, c.lng)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[10px] font-semibold transition-colors cursor-pointer"
                    >
                      <Navigation className="w-3 h-3" />
                      Locate
                    </button>
                  )}
                  {c.dispatched_at ? (
                    <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                      <CheckCircle2 className="w-3 h-3" />
                      Dispatched
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleAction(c.cluster_id, "DISPATCH")}
                      className={`px-2.5 py-1 rounded-lg text-[10px] font-semibold text-white transition-colors cursor-pointer ${
                        isCluster ? "bg-red-600 hover:bg-red-700" : "bg-slate-900 hover:bg-slate-800"
                      }`}
                    >
                      Dispatch
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleAction(c.cluster_id, "RESCUED")}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 text-[10px] font-semibold transition-colors cursor-pointer"
                  >
                    Resolve
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
