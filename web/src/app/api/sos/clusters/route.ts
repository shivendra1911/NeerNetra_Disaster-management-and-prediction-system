import { NextRequest, NextResponse } from "next/server";
import { SOSCluster, CitizenLocation } from "@/lib/types";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

import { GET as getCitizenLocations } from "@/app/api/citizen/locations/route";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const zoneId = searchParams.get("zone_id") || "live";

  // Read durable Firestore-backed citizen locations (never rely on cold in-memory only)
  let citizens: CitizenLocation[] = (global as any).__NEERNETRA_CITIZENS__ || [];
  try {
    const locRes = await getCitizenLocations(req);
    const locData = await locRes.json();
    if (Array.isArray(locData?.citizens) && locData.citizens.length > 0) {
      citizens = locData.citizens;
    }
  } catch {}
  const zoneCitizens = zoneId === "live" || zoneId === "all"
    ? citizens
    : citizens.filter((c) => !c.zone_id || c.zone_id === zoneId);

  const clusters: SOSCluster[] = [];

  if (zoneCitizens.length > 0) {
    const visited = new Set<string>();
    for (let i = 0; i < zoneCitizens.length; i++) {
      const c = zoneCitizens[i];
      if (visited.has(c.id)) continue;
      const group = [c];
      visited.add(c.id);
      for (let j = i + 1; j < zoneCitizens.length; j++) {
        const other = zoneCitizens[j];
        if (visited.has(other.id)) continue;
        if (Math.abs(c.lat - other.lat) < 0.015 && Math.abs(c.lng - other.lng) < 0.015) {
          group.push(other);
          visited.add(other.id);
        }
      }
      const avgLat = group.reduce((sum, g) => sum + g.lat, 0) / group.length;
      const avgLng = group.reduce((sum, g) => sum + g.lng, 0) / group.length;
      const sosCount = group.filter((g) => g.status === "SOS").length;
      clusters.push({
        cluster_id: clusters.length + 1,
        center_lat: avgLat,
        center_lng: avgLng,
        total_people: group.length,
        priority: sosCount > 0 || group.length >= 3 ? "P1" : "P2",
        dispatched: false,
        assigned_team: sosCount > 0 ? "Unassigned (SOS)" : "Monitoring",
      });
    }
  }

  return NextResponse.json(
    {
      status: "success",
      zone_id: zoneId,
      clusters,
      total_citizens: zoneCitizens.length,
    },
    { headers: corsHeaders }
  );
}

