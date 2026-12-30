import * as Location from 'expo-location';

export interface GeoLocation {
  lat: number;
  lng: number;
  accuracy?: number | null;
}

export const getCurrentDeviceLocation = async (): Promise<GeoLocation> => {
  try {
    const { status } = await Location.requestForegroundPermissionsAsync().catch(() => ({ status: 'denied' }));
    if (status !== 'granted') {
      console.warn('[LocationService] Permission denied. Returning fallback zone coordinates.');
      return { lat: 28.5460, lng: 77.2734 };
    }

    // 1. Fast path: Instant cached fused location from Android OS (< 10ms)
    try {
      const lastKnown = await Location.getLastKnownPositionAsync();
      if (lastKnown?.coords?.latitude && lastKnown?.coords?.longitude) {
        return {
          lat: lastKnown.coords.latitude,
          lng: lastKnown.coords.longitude,
          accuracy: lastKnown.coords.accuracy,
        };
      }
    } catch {}

    // 2. Active location request with 3.5s race timeout
    const location = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<any>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);

    if (location?.coords?.latitude && location?.coords?.longitude) {
      return {
        lat: location.coords.latitude,
        lng: location.coords.longitude,
        accuracy: location.coords.accuracy,
      };
    }

    return { lat: 28.5460, lng: 77.2734 };
  } catch (error) {
    console.warn('[LocationService] Failed to acquire GPS position:', error);
    return { lat: 28.5460, lng: 77.2734 };
  }
};

export const getReadableLocationName = async (lat: number, lng: number): Promise<string> => {
  try {
    const places = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
    if (places && places.length > 0) {
      const p = places[0];
      const locality = p.city || p.subregion || p.district || p.name || 'Local Sector';
      const state = p.region || 'UP';
      return `${locality}, ${state}`;
    }
  } catch (err) {
    console.debug('[LocationService] Reverse geocode fallback:', err);
  }

  // Geographic boundary heuristics for known SIH test sectors
  if (lat >= 27.4 && lat <= 27.8 && lng >= 77.4 && lng <= 77.8) {
    return 'Mathura (GLA University Sector), UP';
  }
  if (lat >= 30.3 && lat <= 30.8 && lng >= 79.3 && lng <= 79.8) {
    return 'Chamoli (Alaknanda Basin), Uttarakhand';
  }

  return `Live Sector (${lat.toFixed(3)}°N, ${lng.toFixed(3)}°E)`;
};
