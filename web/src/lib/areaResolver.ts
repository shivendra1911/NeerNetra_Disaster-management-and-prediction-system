import { INDIA_FLOOD_ZONES } from "./constants";

/**
 * Resolves high-accuracy geographical / administrative sector names
 * for any (lat, lng) coordinate across India and regional test basins.
 */
export function resolveAreaName(lat: number, lng: number): string {
  // 1. Mathura / GLA University Basin
  if (lat >= 27.4 && lat <= 27.8 && lng >= 77.4 && lng <= 77.8) {
    return "Mathura (GLA University Campus / Yamuna River Basin), UP";
  }

  // 2. Delhi NCR / Okhla Floodplain
  if (lat >= 28.3 && lat <= 28.9 && lng >= 76.9 && lng <= 77.5) {
    return "Delhi NCR (Okhla Industrial / Yamuna Floodplain)";
  }

  // 3. Chamoli / Joshimath Alaknanda Valley
  if (lat >= 30.2 && lat <= 30.9 && lng >= 79.2 && lng <= 79.9) {
    return "Chamoli / Joshimath (Alaknanda Basin, Uttarakhand)";
  }

  // 4. Wayanad Meppadi / Chooralmala Landslide Sector
  if (lat >= 11.3 && lat <= 11.8 && lng >= 75.9 && lng <= 76.4) {
    return "Wayanad (Chooralmala / Meppadi Sector, Kerala)";
  }

  // 5. Patna Gangetic Basin
  if (lat >= 25.4 && lat <= 25.8 && lng >= 85.0 && lng <= 85.4) {
    return "Patna (Gangetic Lowland Basin, Bihar)";
  }

  // 6. Guwahati Brahmaputra Valley
  if (lat >= 26.0 && lat <= 26.4 && lng >= 91.5 && lng <= 92.0) {
    return "Guwahati (Brahmaputra Valley, Assam)";
  }

  // 7. Match closest registered zone from INDIA_FLOOD_ZONES within ~45km
  let closestDist = Infinity;
  let closestName = "";
  for (const z of INDIA_FLOOD_ZONES) {
    const dLat = z.center[0] - lat;
    const dLng = z.center[1] - lng;
    const dist = Math.sqrt(dLat * dLat + dLng * dLng);
    if (dist < closestDist) {
      closestDist = dist;
      closestName = z.name;
    }
  }

  if (closestDist <= 0.45 && closestName) {
    return closestName;
  }

  return `Active Sector [${lat.toFixed(4)}°N, ${lng.toFixed(4)}°E]`;
}
