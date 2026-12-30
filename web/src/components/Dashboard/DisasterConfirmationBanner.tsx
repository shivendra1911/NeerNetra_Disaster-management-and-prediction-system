"use client";

import React, { useState, useEffect } from "react";
import { AlertTriangle, ShieldAlert, Navigation, Volume2, X, ChevronDown, ChevronUp, Zap, Radio, Phone } from "lucide-react";
import { CollapseCluster } from "@/lib/types";

interface DisasterConfirmationBannerProps {
  onFocusCoordinates?: (lat: number, lng: number) => void;
  activeZoneCenter?: [number, number];
  activeZoneName?: string;
}

export default function DisasterConfirmationBanner({
  onFocusCoordinates,
  activeZoneCenter,
  activeZoneName,
}: DisasterConfirmationBannerProps) {
  const [confirmedClusters, setConfirmedClusters] = useState<CollapseCluster[]>([]);
  const [confirmedLandslides, setConfirmedLandslides] = useState<any[]>([]);
  const [isMinimized, setIsMinimized] = useState<boolean>(false);
  const [isSimulating, setIsSimulating] = useState<boolean>(false);

  const fetchActiveDisasters = async () => {
    try {
      const [clpRes, lsRes] = await Promise.all([
        fetch("/api/collapse/active-clusters"),
        fetch("/api/landslide/active-sectors"),
      ]);

      if (clpRes.ok) {
        const clpData = await clpRes.json();
        if (clpData.clusters && Array.isArray(clpData.clusters)) {
          const confirmed = clpData.clusters.filter((c: any) => {
            const thr = c.quorum_threshold || 3;
            return c.status === "CONFIRMED_COLLAPSE" || (c.reporting_devices && c.reporting_devices.length >= thr);
          });
          setConfirmedClusters(confirmed);
        }
      }

      if (lsRes.ok) {
        const lsData = await lsRes.json();
        if (lsData.sectors && Array.isArray(lsData.sectors)) {
          const confirmedLs = lsData.sectors.filter((s: any) => {
            const thr = s.quorum_threshold || 2;
            return s.status === "CONFIRMED_LANDSLIDE" || (s.reporting_devices && s.reporting_devices.length >= thr);
          });
          setConfirmedLandslides(confirmedLs);
        }
      }
    } catch {}
  };

  useEffect(() => {
    fetchActiveDisasters();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchActiveDisasters();
    }, 12000);
    return () => clearInterval(timer);
  }, []);

  const totalConfirmed = confirmedClusters.length + confirmedLandslides.length;

  const handleSimulateThreePhones = async () => {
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

    const areaName = activeZoneName || "Mathura (GLA University Campus / Yamuna Basin)";

    try {
      const phones = [
        { uuid: `phone_alpha_${Date.now().toString(36).slice(-3)}`, lat: coords.lat, lng: coords.lng, g: 4.8 },
        { uuid: `phone_bravo_${Date.now().toString(36).slice(-3)}`, lat: Number((coords.lat + 0.00015).toFixed(5)), lng: Number((coords.lng + 0.00018).toFixed(5)), g: 4.5 },
        { uuid: `phone_charlie_${Date.now().toString(36).slice(-3)}`, lat: Number((coords.lat - 0.00015).toFixed(5)), lng: Number((coords.lng - 0.00015).toFixed(5)), g: 4.9 },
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
            free_fall_ms: 360,
            area_name: areaName,
            confidence: 0.98,
          }),
        });
      }

      await fetchActiveDisasters();
      setIsMinimized(false);
    } catch {}
    setIsSimulating(false);
  };

  const handleLocate = (lat: number, lng: number) => {
    if (onFocusCoordinates) {
      onFocusCoordinates(lat, lng);
    } else if (typeof window !== "undefined") {
      if (window.location.pathname === "/radar") {
        window.location.search = `?lat=${lat}&lng=${lng}`;
      } else {
        window.location.href = `/radar?lat=${lat}&lng=${lng}`;
      }
    }
  };

  if (totalConfirmed === 0) {
    return null;
  }

  const primaryCluster = confirmedClusters[0];
  const primaryLandslide = confirmedLandslides[0];

  const isCollapse = !!primaryCluster;
  const areaName = isCollapse
    ? primaryCluster.area_name || `Active Sector [${primaryCluster.centroid_lat.toFixed(4)}°N, ${primaryCluster.centroid_lng.toFixed(4)}°E]`
    : primaryLandslide?.sector_name || "Active Sector";

  const lat = isCollapse ? primaryCluster.centroid_lat : primaryLandslide?.lat || 0;
  const lng = isCollapse ? primaryCluster.centroid_lng : primaryLandslide?.lng || 0;
  const phoneCount = isCollapse ? primaryCluster.reporting_devices.length : primaryLandslide?.reporting_devices?.length || 0;
  const totalActive = isCollapse
    ? (primaryCluster as any).total_active_phones || Math.max(3, phoneCount)
    : primaryLandslide?.total_active_phones || Math.max(3, phoneCount);
  const peakG = isCollapse ? primaryCluster.max_peak_g : primaryLandslide?.latest_tremor_g || 0;

  if (isMinimized) {
    return (
      <aside aria-label="Emergency alerts" className="sticky top-0 z-[60] w-full bg-red-600 text-white shadow-lg border-b-2 border-red-700 font-sans">
        <div className="max-w-[1800px] mx-auto px-4 py-2 flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-white animate-ping" />
            <span className="font-extrabold uppercase tracking-wider">
              {phoneCount}/{totalActive} PHONES CONFIRMED IN {areaName.toUpperCase()}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => handleLocate(lat, lng)}
              className="px-2.5 py-1 rounded-md bg-white text-red-700 font-bold hover:bg-red-50 text-[11px] flex items-center gap-1 transition"
            >
              <Navigation className="w-3 h-3" />
              <span>Locate on Map</span>
            </button>
            <button
              onClick={() => setIsMinimized(false)}
              className="px-2 py-1 rounded-md bg-red-700 hover:bg-red-800 text-white font-bold text-[11px] flex items-center gap-1 transition"
            >
              <span>Expand Details</span>
              <ChevronDown className="w-3 h-3" />
            </button>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside aria-label="Critical emergency alerts" className="sticky top-0 z-[60] w-full bg-gradient-to-r from-red-650 via-red-600 to-rose-700 text-white shadow-2xl border-b-4 border-red-800 font-sans animate-fade-in">
      <div className="max-w-[1800px] mx-auto px-4 py-3 sm:px-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          
          {/* Left: Pulsing Icon & Main Headline */}
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-2xl bg-white/20 border border-white/40 flex items-center justify-center shrink-0 shadow-inner mt-0.5 animate-pulse">
              <ShieldAlert className="w-6 h-6 text-white" />
            </div>

            <div className="space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="px-2.5 py-0.5 rounded-full bg-white text-red-700 text-[11px] font-black uppercase tracking-wider shadow-sm flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-red-600 animate-ping inline-block" />
                  CRITICAL DISASTER CONFIRMED
                </span>
                <span className="text-white font-extrabold text-sm sm:text-base font-display flex items-center gap-1.5">
                  {isCollapse
                    ? `${phoneCount}/${totalActive} PHONES DROPPED IN THIS AREA`
                    : `${phoneCount}/${totalActive} PHONES REPORTED GROUND TREMOR`}
                </span>
              </div>

              {/* Exact Location & Disaster Cause Details */}
              <div className="text-xs sm:text-sm text-red-50 flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-bold text-white bg-black/25 px-2.5 py-0.5 rounded-md border border-white/20">
                  {areaName}
                </span>
                <span className="font-mono text-red-100 text-xs">
                  ({lat.toFixed(5)}°N, {lng.toFixed(5)}°E &bull; {isCollapse ? "100m Radius" : "2.5km Sector"})
                </span>
                <span className="text-white/80 font-medium">
                  &bull; Peak: {peakG.toFixed(2)}G
                </span>
                <span className="text-amber-200 font-bold">
                  &bull; {isCollapse ? "Structural Collapse Confirmed" : "Landslide Quorum Confirmed"}
                </span>
              </div>
            </div>
          </div>

          {/* Right: Action Buttons */}
          <div className="flex items-center gap-2 self-end md:self-center shrink-0">
            <button
              onClick={() => handleLocate(lat, lng)}
              className="px-3.5 py-2 rounded-xl bg-white hover:bg-red-50 text-red-700 font-black text-xs shadow-md transition flex items-center gap-1.5 cursor-pointer"
              title="Fly map directly to 100m disaster impact circle"
            >
              <Navigation className="w-3.5 h-3.5 text-red-600" />
              <span>Locate On Map</span>
            </button>

            <button
              onClick={() => {
                fetch("/api/collapse/dispatch-usar", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ cluster_id: primaryCluster?.cluster_id }),
                }).catch(() => {});
              }}
              className="px-3 py-2 rounded-xl bg-red-950/70 hover:bg-black/60 text-white font-bold text-xs border border-white/30 transition flex items-center gap-1.5 cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5 text-amber-300" />
              <span>USAR En Route</span>
            </button>

            <button
              onClick={() => setIsMinimized(true)}
              className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
              title="Minimize banner"
            >
              <ChevronUp className="w-4 h-4" />
            </button>
          </div>

        </div>
      </div>
    </aside>
  );
}
