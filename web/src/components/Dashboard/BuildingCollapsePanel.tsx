"use client";

import React, { useState, useEffect } from "react";
import { AlertTriangle, ShieldAlert, CheckCircle2, Navigation, Clock, Activity, RotateCcw, Zap, Smartphone } from "lucide-react";
import { resolveAreaName } from "@/lib/areaResolver";

export interface CollapseCluster {
  cluster_id: string;
  status: "PENDING_QUORUM" | "CONFIRMED_COLLAPSE" | "RESOLVED_SAFE";
  priority: string;
  centroid_lat: number;
  centroid_lng: number;
  radius_meters: number;
  reporting_devices: string[];
  trapped_headcount: number;
  first_detected_at: string;
  last_report_at: string;
  max_peak_g: number;
  average_confidence: number;
  elapsed_seconds?: number;
  total_active_phones?: number;
  quorum_threshold?: number;
  reporting_devices_details?: Array<{
    device_id: string;
    phone_model?: string;
    peak_g: number;
    free_fall_ms?: number;
    timestamp: string;
    lat?: number;
    lng?: number;
  }>;
  area_name?: string;
  disaster_type?: string;
  disaster_title?: string;
  disaster_description?: string;
  confirmation_evidence?: string;
}

interface BuildingCollapsePanelProps {
  collapseClusters?: CollapseCluster[];
  onDispatchUSAR?: (clusterId: string) => void;
  onFocusCoordinates?: (lat: number, lng: number) => void;
  activeZoneCenter?: [number, number];
  activeZoneName?: string;
}

export default function BuildingCollapsePanel({
  collapseClusters: propClusters,
  onDispatchUSAR,
  onFocusCoordinates,
  activeZoneCenter,
  activeZoneName,
}: BuildingCollapsePanelProps) {
  const [clusters, setClusters] = useState<CollapseCluster[]>(propClusters || []);
  const [dispatchedIds, setDispatchedIds] = useState<Set<string>>(new Set());
  const [isSimulating, setIsSimulating] = useState(false);

  const fetchClusters = async () => {
    try {
      const res = await fetch("/api/collapse/active-clusters");
      if (res.ok) {
        const data = await res.json();
        setClusters(data.clusters || []);
      }
    } catch {}
  };

  useEffect(() => {
    if (propClusters && propClusters.length > 0) {
      setClusters(propClusters);
    }
    fetchClusters();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchClusters();
    }, 12000);
    return () => clearInterval(timer);
  }, [propClusters]);

  const totalTrapped = clusters.reduce((acc, c) => acc + (c.trapped_headcount || c.reporting_devices.length), 0);
  const confirmedCount = clusters.filter((c) => {
    const thr = c.quorum_threshold || 3;
    return c.status === "CONFIRMED_COLLAPSE" || (c.reporting_devices && c.reporting_devices.length >= thr);
  }).length;

  const handleDispatch = (cid: string) => {
    setDispatchedIds((prev) => new Set(prev).add(cid));
    fetch("/api/collapse/dispatch-usar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cluster_id: cid }),
    }).catch(() => {});
    if (onDispatchUSAR) {
      onDispatchUSAR(cid);
    }
  };

  const getLocalityLabel = (lat: number, lng: number) => {
    return resolveAreaName(lat, lng);
  };

  const handleSimulateShock = async () => {
    setIsSimulating(true);
    let coords = {
      lat: activeZoneCenter ? activeZoneCenter[0] : 27.6048,
      lng: activeZoneCenter ? activeZoneCenter[1] : 77.5996,
    };
    if (typeof window !== "undefined" && "geolocation" in navigator && !activeZoneCenter) {
      try {
        const pos = await new Promise<GeolocationPosition>((res, rej) =>
          navigator.geolocation.getCurrentPosition(res, rej, { timeout: 1500 })
        );
        if (pos?.coords) {
          coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        }
      } catch {}
    }
    const area = activeZoneName || getLocalityLabel(coords.lat, coords.lng);
    try {
      const res = await fetch("/api/collapse/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_uuid: `phone_alpha_${Math.random().toString(36).slice(-4)}`,
          lat: coords.lat,
          lng: coords.lng,
          peak_g: 4.8,
          confidence: 0.94,
          area_name: area,
        }),
      });
      if (res.ok) {
        await fetchClusters();
      }
    } catch {}
    setIsSimulating(false);
  };

  const handleSimulateQuorum = async () => {
    setIsSimulating(true);
    let coords = {
      lat: activeZoneCenter ? activeZoneCenter[0] : 27.6048,
      lng: activeZoneCenter ? activeZoneCenter[1] : 77.5996,
    };
    if (typeof window !== "undefined" && "geolocation" in navigator && !activeZoneCenter) {
      try {
        const pos = await new Promise<GeolocationPosition>((res, rej) =>
          navigator.geolocation.getCurrentPosition(res, rej, { timeout: 1500 })
        );
        if (pos?.coords) {
          coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        }
      } catch {}
    }
    const area = activeZoneName || getLocalityLabel(coords.lat, coords.lng);
    try {
      const phones = [
        { uuid: `phone_alpha_${Date.now().toString(36).slice(-3)}`, lat: coords.lat, lng: coords.lng, g: 4.9 },
        { uuid: `phone_bravo_${Date.now().toString(36).slice(-3)}`, lat: Number((coords.lat + 0.00015).toFixed(5)), lng: Number((coords.lng + 0.00018).toFixed(5)), g: 4.6 },
        { uuid: `phone_charlie_${Date.now().toString(36).slice(-3)}`, lat: Number((coords.lat - 0.00015).toFixed(5)), lng: Number((coords.lng - 0.00015).toFixed(5)), g: 4.7 },
      ];
      for (const p of phones) {
        await fetch("/api/collapse/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            device_uuid: p.uuid,
            lat: p.lat,
            lng: p.lng,
            peak_g: p.g,
            area_name: area,
            free_fall_ms: 360,
            confidence: 0.98,
          }),
        });
      }
      await fetchClusters();
    } catch {}
    setIsSimulating(false);
  };

  const handleReset = async () => {
    try {
      await fetch("/api/collapse/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      });
      setClusters([]);
      setDispatchedIds(new Set());
    } catch {}
  };

  return (
    <div className="rounded-3xl bg-white shadow-sm border border-slate-200 p-6 space-y-4 text-slate-800 font-sans h-full flex flex-col">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-800 shrink-0">
            <AlertTriangle className={`w-4 h-4 ${confirmedCount > 0 ? "text-red-600 animate-pulse" : "text-slate-600"}`} aria-hidden />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-extrabold uppercase tracking-wider text-slate-800 font-display">
                Building Collapse Alert
              </h3>
              {confirmedCount > 0 && (
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping inline-block" />
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={handleSimulateShock}
            disabled={isSimulating}
            className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs font-bold text-slate-700 transition flex items-center gap-1.5 cursor-pointer shadow-2xs"
            title="Simulate 1 phone hitting shock threshold (Disarm test)"
          >
            <Zap className="w-3.5 h-3.5 text-amber-500" />
            <span>Simulate 1 Phone</span>
          </button>

          <button
            onClick={handleSimulateQuorum}
            disabled={isSimulating}
            className="px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer shadow-xs"
            title="Simulate 3+ phones falling simultaneously within 100m (USAR Collapse Quorum)"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-white" />
            <span>Simulate 3+ Quorum</span>
          </button>

          {clusters.length > 0 && (
            <button
              onClick={handleReset}
              className="p-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-600 transition cursor-pointer"
              title="Reset simulation data"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}

          <span
            className={`text-[10px] font-bold px-2.5 py-1 rounded-full uppercase tracking-wider ${
              confirmedCount > 0
                ? "bg-red-500/10 text-red-700 border border-red-500/20"
                : "bg-emerald-500/10 text-emerald-700 border border-emerald-500/20"
            }`}
          >
            {confirmedCount > 0 ? `${confirmedCount} Confirmed Alert` : "All Structures Stable"}
          </span>
        </div>
      </div>

      {/* Clusters List */}
      <div className="space-y-3 flex-1 overflow-y-auto max-h-[440px] pr-1">
        {clusters.length === 0 ? (
          <div className="p-8 text-center text-slate-500 text-xs space-y-2 rounded-2xl bg-slate-50 border border-slate-100">
            <p className="font-semibold text-slate-700">No active structural collapse detected.</p>
            <p className="text-slate-500 text-[11px]">
              System continuously listening for phone accelerometer shockwaves (&gt; 3.5g). When phones hit the threshold, the location and phone count will appear here.
            </p>
          </div>
        ) : (
          clusters.map((cluster) => {
            const phoneCount = cluster.reporting_devices ? cluster.reporting_devices.length : 1;
            const threshold = cluster.quorum_threshold || 3;
            const activeNodes = cluster.total_active_phones || Math.max(3, phoneCount);
            const isConfirmed = cluster.status === "CONFIRMED_COLLAPSE" || phoneCount >= threshold;
            const isDispatched = dispatchedIds.has(cluster.cluster_id) || Boolean((cluster as any).dispatched);
            const area = cluster.area_name || getLocalityLabel(cluster.centroid_lat, cluster.centroid_lng);

            return (
              <div
                key={cluster.cluster_id}
                className={`p-5 rounded-2xl border transition-all ${
                  isDispatched
                    ? "bg-slate-50/80 border-slate-200 opacity-95"
                    : isConfirmed
                    ? "bg-red-50/90 border-red-300 shadow-md ring-1 ring-red-400"
                    : "bg-amber-50/70 border-amber-200"
                }`}
              >
                {/* Critical Disaster Confirmation Callout */}
                {isConfirmed && (
                  <div className="mb-3.5 p-3 rounded-xl bg-red-600 text-white shadow-sm flex flex-col gap-1 border border-red-700">
                    <div className="flex items-center gap-2 font-black text-xs uppercase tracking-wider">
                      <span className="w-2.5 h-2.5 rounded-full bg-white animate-ping" />
                      <span>DISASTER CONFIRMED: {phoneCount}/{activeNodes} PHONES DROPPED</span>
                    </div>
                    <p className="text-xs text-red-50 leading-relaxed font-medium">
                      In <strong className="text-white underline">{area}</strong>, {phoneCount} phones dropped simultaneously within 100m, meeting the {threshold}-phone threshold.
                    </p>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-2 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-extrabold text-sm text-slate-900 font-display">
                        Structural Collapse Cluster #{cluster.cluster_id.slice(-6).toUpperCase()}
                      </span>
                      <span
                        className={`text-[10px] font-black px-2.5 py-0.5 rounded-full uppercase tracking-wider ${
                          isConfirmed
                            ? "bg-red-600 text-white animate-pulse"
                            : "bg-amber-500 text-white"
                        }`}
                      >
                        {isConfirmed ? "Quorum Reached — Confirmed" : "Awaiting Quorum"}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                      <span className="text-red-700 font-black text-sm">
                        {phoneCount} / {threshold}
                      </span>
                      <span>devices dropped ({activeNodes} active nearby)</span>
                      <span className="text-slate-400">•</span>
                      <span className="text-slate-600 font-mono text-[11px]">
                        {isConfirmed ? "CONFIRMED" : `${Math.min(100, Math.round((phoneCount / Math.max(1, threshold)) * 100))}%`}
                      </span>
                    </div>

                    {/* Reporting Phone Nodes Roster */}
                    <div className="p-2.5 rounded-xl bg-white/90 border border-slate-200 text-xs space-y-1.5 shadow-2xs">
                      <div className="text-[11px] font-extrabold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                        <Smartphone className="w-3.5 h-3.5 text-slate-600" />
                        <span>Fallen Devices in 100m Sector ({phoneCount}):</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5">
                        {cluster.reporting_devices.map((devId, idx) => {
                          const det = cluster.reporting_devices_details?.find((d) => d.device_id === devId);
                          return (
                            <div
                              key={devId}
                              className="p-1.5 rounded-lg bg-red-50 border border-red-200 text-[11px] font-mono flex items-center justify-between gap-2 text-red-900"
                            >
                              <span className="truncate font-bold">
                                {det?.phone_model || `Device ${idx + 1} (${devId.slice(-6)})`}
                              </span>
                              <span className="font-black text-red-600 shrink-0 text-[10px]">
                                {det?.peak_g ? `${det.peak_g.toFixed(1)}G` : "FALLEN"}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    <div className="text-xs text-slate-600 flex flex-wrap items-center gap-3 pt-1">
                      <span className="flex items-center gap-1 text-slate-800 font-mono font-extrabold">
                        <Activity className="w-3.5 h-3.5 text-red-500" />
                        Peak Impact: {cluster.max_peak_g.toFixed(1)}g
                      </span>
                      <span className="text-slate-500 font-medium">
                        Confidence: {Math.round(cluster.average_confidence * 100)}%
                      </span>
                      <span className="text-slate-900 font-bold bg-slate-100 px-2 py-0.5 rounded-md text-[11px] border border-slate-200">
                        📍 {area}
                      </span>
                      <span className="text-slate-500 font-mono text-[11px]">
                        ({cluster.centroid_lat.toFixed(4)}°N, {cluster.centroid_lng.toFixed(4)}°E ±{cluster.radius_meters || 100}m)
                      </span>
                    </div>
                  </div>

                  <div className="flex sm:flex-col items-center sm:items-end gap-2 shrink-0">
                    {isDispatched ? (
                      <span className="text-xs font-bold text-emerald-700 flex items-center gap-1 bg-emerald-100 px-3 py-1.5 rounded-xl border border-emerald-300">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        USAR En Route
                      </span>
                    ) : (
                      <button
                        onClick={() => handleDispatch(cluster.cluster_id)}
                        className={`text-xs font-bold px-4 py-2 rounded-xl flex items-center gap-1.5 shadow-sm transition-all cursor-pointer ${
                          isConfirmed
                            ? "bg-red-600 hover:bg-red-700 text-white animate-pulse"
                            : "bg-slate-800 hover:bg-slate-900 text-white"
                        }`}
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        <span>Dispatch USAR Brigade</span>
                      </button>
                    )}

                    {onFocusCoordinates && (
                      <button
                        onClick={() => onFocusCoordinates(cluster.centroid_lat, cluster.centroid_lng)}
                        className="text-xs text-slate-600 hover:text-slate-900 font-bold flex items-center gap-1 transition-colors px-2 py-1 rounded-lg hover:bg-slate-100"
                      >
                        <Navigation className="w-3 h-3 text-slate-600" />
                        <span>Locate on Map</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
