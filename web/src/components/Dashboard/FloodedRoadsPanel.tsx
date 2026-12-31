"use client";

import React, { useEffect, useState } from "react";
import { Droplets, MapPin, ShieldAlert, CheckCircle2 } from "lucide-react";

interface PortalHazard {
  id: string;
  lat: number;
  lng: number;
  radiusM: number;
  kind: string;
  confirmCount: number;
  clearCount: number;
  confirmed: boolean;
  updatedAt: number;
  reporterName?: string;
}

interface FloodedRoadsPanelProps {
  onFocusCoordinates?: (lat: number, lng: number) => void;
}

function relAge(ms?: number): string {
  if (!ms) return "—";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m ago`;
}

export default function FloodedRoadsPanel({ onFocusCoordinates }: FloodedRoadsPanelProps) {
  const [zones, setZones] = useState<PortalHazard[]>([]);
  const [confirmedCount, setConfirmedCount] = useState(0);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await fetch("/api/hazards", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (active && Array.isArray(data.zones)) {
          setZones(data.zones);
          setConfirmedCount(Number(data.confirmed_count) || 0);
        }
      } catch {}
    };
    poll();
    const t = setInterval(poll, 12000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, []);

  return (
    <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-4 py-3 bg-[#0f172a] text-white flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-sky-500/15 border border-sky-400/25 flex items-center justify-center shrink-0">
            <Droplets className="w-3.5 h-3.5 text-sky-300" />
          </div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-white truncate">
            Flooded Roads
          </h3>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {confirmedCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-red-500/25 text-red-200 border border-red-400/30 text-[10px] font-bold tabular-nums">
              {confirmedCount} Confirmed
            </span>
          )}
          <span className="px-2 py-0.5 rounded-full bg-white/10 text-slate-200 text-[10px] font-semibold tabular-nums">
            {zones.length}
          </span>
        </div>
      </div>

      <div className="divide-y divide-slate-100 max-h-[260px] overflow-y-auto">
        {zones.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-400 flex flex-col items-center gap-1.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-500/70" />
            <span>No flooded roads reported right now.</span>
          </div>
        ) : (
          zones.map((z) => (
            <div key={z.id} className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-slate-50">
              <div className="flex items-start gap-2.5 min-w-0">
                <ShieldAlert
                  className={`w-4 h-4 mt-0.5 shrink-0 ${z.confirmed ? "text-red-600" : "text-amber-500"}`}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-slate-900 truncate">
                      {z.confirmed ? "Confirmed Flooded" : "Reported Flooded"}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        z.confirmed
                          ? "bg-red-100 text-red-700"
                          : "bg-amber-100 text-amber-800"
                      }`}
                    >
                      {z.confirmCount} {z.confirmCount === 1 ? "report" : "reports"}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                    {z.lat.toFixed(4)}, {z.lng.toFixed(4)} · {relAge(z.updatedAt)}
                    {z.reporterName ? ` · ${z.reporterName}` : ""}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onFocusCoordinates?.(z.lat, z.lng)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold shrink-0"
              >
                <MapPin className="w-3 h-3" />
                Map
              </button>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
