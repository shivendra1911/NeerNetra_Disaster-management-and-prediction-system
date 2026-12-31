"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertOctagon,
  Battery,
  Crosshair,
  Droplets,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Users,
  WifiOff,
  Send,
} from "lucide-react";
import { CitizenLocation, CollapseCluster } from "@/lib/types";

type QueueFilter = "ALL" | "SOS" | "MISSING" | "FLOODED" | "OFFLINE" | "SAFE";

interface PortalHazard {
  id: string;
  lat: number;
  lng: number;
  radiusM?: number;
  confirmCount: number;
  confirmed: boolean;
  updatedAt: number;
  reporterName?: string;
}

interface SilentCluster {
  cluster_id?: string;
  id?: string;
  lat: number;
  lng: number;
  count?: number;
  missing_count?: number;
  cause?: string;
  area_name?: string;
  updated_at?: number;
}

interface QueueItem {
  id: string;
  group: Exclude<QueueFilter, "ALL">;
  priority: number; // lower = more urgent
  badge: string;
  badgeClass: string;
  title: string;
  subtitle: string;
  meta: string;
  lat: number;
  lng: number;
  ageText: string;
}

interface PriorityIncidentQueueProps {
  citizens: CitizenLocation[];
  collapseClusters: CollapseCluster[];
  onFocus: (lat: number, lng: number, zoom?: number) => void;
  onBroadcastAlert: () => void;
}

function relAge(msOrMin?: number, isMinutes = false): string {
  if (msOrMin == null || !Number.isFinite(msOrMin)) return "—";
  if (isMinutes) {
    if (msOrMin < 1) return "Just now";
    if (msOrMin < 60) return `${Math.round(msOrMin)}m ago`;
    return `${Math.floor(msOrMin / 60)}h ${Math.round(msOrMin % 60)}m ago`;
  }
  const sec = Math.max(0, Math.floor((Date.now() - msOrMin) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ${min % 60}m ago`;
}

export default function PriorityIncidentQueue({
  citizens,
  collapseClusters,
  onFocus,
  onBroadcastAlert,
}: PriorityIncidentQueueProps) {
  const [filter, setFilter] = useState<QueueFilter>("ALL");
  const [hazards, setHazards] = useState<PortalHazard[]>([]);
  const [silentClusters, setSilentClusters] = useState<SilentCluster[]>([]);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const [hzRes, slRes] = await Promise.all([
          fetch("/api/hazards", { cache: "no-store" }),
          fetch("/api/survival/active-clusters", { cache: "no-store" }),
        ]);
        if (hzRes.ok) {
          const hd = await hzRes.json();
          if (alive && Array.isArray(hd?.zones)) setHazards(hd.zones);
        }
        if (slRes.ok) {
          const sd = await slRes.json();
          if (alive && Array.isArray(sd?.clusters)) {
            setSilentClusters(
              sd.clusters.filter(
                (c: any) => c.cause === "SILENT_CLUSTER" || c.cause === "SUSPECT_SILENT"
              )
            );
          }
        }
      } catch {}
    };
    poll();
    const t = setInterval(poll, 10000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const items = useMemo<QueueItem[]>(() => {
    const out: QueueItem[] = [];

    for (const c of citizens) {
      if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng) || (Math.abs(c.lat) < 0.001 && Math.abs(c.lng) < 0.001)) {
        continue;
      }
      const isSos = c.status === "SOS";
      const isOffline = !c.is_live || Boolean(c.is_cached_dtn);
      const bat = Number.isFinite(c.battery_pct) && (c.battery_pct || 0) > 0 ? `${Math.round(c.battery_pct!)}%` : null;
      const hopInfo = c.mesh_hops > 0 ? `${c.mesh_hops} hop${c.mesh_hops === 1 ? "" : "s"}` : c.is_cached_dtn ? "Mesh DTN" : "Direct";
      const age =
        c.captured_at_iso && Number.isFinite(Date.parse(c.captured_at_iso))
          ? relAge(Date.parse(c.captured_at_iso))
          : relAge(c.last_seen_minutes_ago, true);

      if (isSos) {
        out.push({
          id: `cit_${c.device_uuid}`,
          group: "SOS",
          priority: c.is_live ? 1 : 2,
          badge: c.sos_type?.includes("LIVE") ? "LIVE SOS" : "ACTIVE SOS",
          badgeClass: "bg-red-100 text-red-700 border-red-200",
          title: c.name || `Device ${c.device_uuid.slice(-4)}`,
          subtitle: c.sos_type ? c.sos_type.replace(/_/g, " ") : "Distress alert",
          meta: [bat ? `Bat ${bat}` : null, hopInfo, `${c.lat.toFixed(4)}, ${c.lng.toFixed(4)}`].filter(Boolean).join(" · "),
          lat: c.lat,
          lng: c.lng,
          ageText: age,
        });
      } else if (isOffline) {
        out.push({
          id: `cit_${c.device_uuid}`,
          group: "OFFLINE",
          priority: 5,
          badge: c.is_cached_dtn ? "DTN CACHE" : "LAST SEEN",
          badgeClass: "bg-violet-100 text-violet-700 border-violet-200",
          title: c.name || `Device ${c.device_uuid.slice(-4)}`,
          subtitle: c.relayed_via_gateway
            ? `Relayed via ${String(c.relayed_via_gateway).slice(-4)}`
            : "Last known location",
          meta: [bat ? `Bat ${bat}` : null, hopInfo, `${c.lat.toFixed(4)}, ${c.lng.toFixed(4)}`].filter(Boolean).join(" · "),
          lat: c.lat,
          lng: c.lng,
          ageText: age,
        });
      } else {
        out.push({
          id: `cit_${c.device_uuid}`,
          group: "SAFE",
          priority: 6,
          badge: "LIVE SAFE",
          badgeClass: "bg-emerald-100 text-emerald-700 border-emerald-200",
          title: c.name || `Device ${c.device_uuid.slice(-4)}`,
          subtitle: "Online citizen check-in",
          meta: [bat ? `Bat ${bat}` : null, `${c.lat.toFixed(4)}, ${c.lng.toFixed(4)}`].filter(Boolean).join(" · "),
          lat: c.lat,
          lng: c.lng,
          ageText: age,
        });
      }
    }

    for (const cl of collapseClusters) {
      const count = cl.trapped_headcount || cl.reporting_devices?.length || 1;
      out.push({
        id: `clp_${cl.cluster_id}`,
        group: "MISSING",
        priority: 2,
        badge: cl.status === "CONFIRMED_COLLAPSE" ? "SHOCK CLUSTER" : "REVIEW SHOCK",
        badgeClass: "bg-rose-100 text-rose-800 border-rose-200",
        title: cl.area_name || "Phone Drop Cluster",
        subtitle: `${count} phone${count === 1 ? "" : "s"} impacted`,
        meta: `${cl.centroid_lat.toFixed(4)}, ${cl.centroid_lng.toFixed(4)}`,
        lat: cl.centroid_lat,
        lng: cl.centroid_lng,
        ageText: (() => {
          const ts = (cl as any).detected_at || (cl as any).triggered_at || (cl as any).created_at || (cl as any).updated_at;
          if (typeof ts === "number") return relAge(ts);
          if (typeof ts === "string" && Number.isFinite(Date.parse(ts))) return relAge(Date.parse(ts));
          return "—";
        })(),
      });
    }

    for (const sc of silentClusters) {
      const cnt = sc.missing_count || sc.count || 1;
      out.push({
        id: `sil_${sc.cluster_id || sc.id || `${sc.lat}_${sc.lng}`}`,
        group: "MISSING",
        priority: 2,
        badge: "GONE SILENT",
        badgeClass: "bg-rose-100 text-rose-800 border-rose-200",
        title: sc.area_name || "Silent Phones Nearby",
        subtitle: `${cnt} healthy phone${cnt === 1 ? "" : "s"} stopped responding`,
        meta: `${Number(sc.lat).toFixed(4)}, ${Number(sc.lng).toFixed(4)}`,
        lat: Number(sc.lat),
        lng: Number(sc.lng),
        ageText: sc.updated_at ? relAge(sc.updated_at) : "—",
      });
    }

    for (const hz of hazards) {
      out.push({
        id: `hz_${hz.id}`,
        group: "FLOODED",
        priority: hz.confirmed ? 3 : 4,
        badge: hz.confirmed ? "FLOOD CONFIRMED" : "FLOOD REPORT",
        badgeClass: hz.confirmed
          ? "bg-red-100 text-red-700 border-red-200"
          : "bg-amber-100 text-amber-800 border-amber-200",
        title: hz.confirmed ? "Confirmed Flooded Road" : "Reported Flooded Road",
        subtitle: `${hz.confirmCount} report${hz.confirmCount === 1 ? "" : "s"}${hz.reporterName ? ` · ${hz.reporterName}` : ""}`,
        meta: `${hz.lat.toFixed(4)}, ${hz.lng.toFixed(4)}`,
        lat: hz.lat,
        lng: hz.lng,
        ageText: relAge(hz.updatedAt),
      });
    }

    out.sort((a, b) => a.priority - b.priority);
    return out;
  }, [citizens, collapseClusters, silentClusters, hazards]);

  const counts = useMemo(() => {
    const c = { ALL: items.length, SOS: 0, MISSING: 0, FLOODED: 0, OFFLINE: 0, SAFE: 0 };
    for (const i of items) c[i.group]++;
    return c;
  }, [items]);

  const visible = useMemo(
    () => (filter === "ALL" ? items : items.filter((i) => i.group === filter)),
    [items, filter]
  );

  const tabs: Array<{ key: QueueFilter; label: string }> = [
    { key: "ALL", label: `All (${counts.ALL})` },
    { key: "SOS", label: `SOS (${counts.SOS})` },
    { key: "MISSING", label: `Missing (${counts.MISSING})` },
    { key: "FLOODED", label: `Flooded (${counts.FLOODED})` },
    { key: "OFFLINE", label: `Offline (${counts.OFFLINE})` },
    { key: "SAFE", label: `Safe (${counts.SAFE})` },
  ];

  const renderIcon = (g: QueueItem["group"]) => {
    if (g === "SOS") return <AlertOctagon className="w-4 h-4 text-red-600 shrink-0" />;
    if (g === "MISSING") return <ShieldAlert className="w-4 h-4 text-rose-700 shrink-0" />;
    if (g === "FLOODED") return <Droplets className="w-4 h-4 text-amber-600 shrink-0" />;
    if (g === "OFFLINE") return <WifiOff className="w-4 h-4 text-violet-600 shrink-0" />;
    return <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />;
  };

  return (
    <div className="rounded-2xl bg-white border border-slate-200 p-4 sm:p-5 shadow-sm flex flex-col flex-1 text-slate-900 space-y-3">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="flex items-center gap-2 min-w-0">
          <Radio className="w-4 h-4 text-red-600 shrink-0" />
          <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-900 truncate">
            Priority Incident Queue
          </h2>
        </div>
        {counts.SOS > 0 ? (
          <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700 border border-red-200 text-[10px] font-black shrink-0 animate-pulse">
            {counts.SOS} SOS
          </span>
        ) : (
          <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold shrink-0">
            {counts.ALL} Tracked
          </span>
        )}
      </div>

      {/* Filter Chips */}
      <div className="flex flex-wrap gap-1.5">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setFilter(t.key)}
            className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition cursor-pointer ${
              filter === t.key
                ? "bg-slate-900 text-white"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Queue List */}
      <div className="space-y-2 max-h-[500px] overflow-y-auto pr-1 flex-1">
        {visible.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400 flex flex-col items-center gap-1.5">
            <Users className="w-5 h-5 text-slate-300" />
            <span>No {filter === "ALL" ? "active incidents or devices" : filter.toLowerCase()} reported right now.</span>
          </div>
        ) : (
          visible.map((item) => (
            <div
              key={item.id}
              className="p-3 rounded-xl bg-slate-50 border border-slate-200/80 hover:border-slate-300 transition flex items-start justify-between gap-2.5"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <div className="mt-0.5">{renderIcon(item.group)}</div>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`text-[9px] font-black px-1.5 py-0.5 rounded border uppercase tracking-wide ${item.badgeClass}`}>
                      {item.badge}
                    </span>
                    <span className="text-[10px] font-semibold text-slate-400">{item.ageText}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-900 truncate">{item.title}</div>
                  <div className="text-[11px] text-slate-600 truncate">{item.subtitle}</div>
                  <div className="text-[10px] text-slate-400 font-mono truncate">{item.meta}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onFocus(item.lat, item.lng, item.group === "FLOODED" ? 16 : 16)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                title="Focus map on this location"
              >
                <Crosshair className="w-3 h-3" />
                <span>Focus</span>
              </button>
            </div>
          ))
        )}
      </div>

      {/* Command Action */}
      <button
        type="button"
        onClick={onBroadcastAlert}
        className="w-full h-[40px] rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold flex items-center justify-center gap-2 transition shadow-sm cursor-pointer"
      >
        <Send className="w-3.5 h-3.5" />
        <span>Broadcast Alert to Affected Phones</span>
      </button>
    </div>
  );
}
