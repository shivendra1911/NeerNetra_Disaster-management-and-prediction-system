import * as Location from 'expo-location';

export interface GeoLocation {
  lat: number;
  lng: number;
  accuracy?: number | null;
  timestamp: number;
}

function usable(pos:Location.LocationObject|null|undefined):pos is Location.LocationObject {
  if(!pos || pos.mocked || !Number.isFinite(pos.timestamp))return false;
  const age=Date.now()-pos.timestamp;
  const {latitude:lat,longitude:lng}=pos.coords;
  return age>=-5000 && age<=60000 && Math.abs(lat)<=90 && Math.abs(lng)<=180 &&
    (Math.abs(lat)>=0.001||Math.abs(lng)>=0.001);
}

export const getCurrentDeviceLocation = async (): Promise<GeoLocation | null> => {
  try {
    const { status } = await Location.requestForegroundPermissionsAsync().catch(() => ({ status: 'denied' }));
    if (status !== 'granted') {
      console.warn('[LocationService] Permission denied; no synthetic fallback returned.');
      return null;
    }

    // 1. Fast path: Instant cached fused location from Android OS (< 10ms)
    try {
      const lastKnown = await Location.getLastKnownPositionAsync({maxAge:60000,requiredAccuracy:100});
      if (usable(lastKnown)) {
        return {
          timestamp:lastKnown.timestamp,
          lat: lastKnown.coords.latitude,
          lng: lastKnown.coords.longitude,
          accuracy: lastKnown.coords.accuracy,
        };
      }
    } catch {}

    // 2. Active location request with 4s race timeout
    const location = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<any>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);

    if (usable(location)) {
      return {
        timestamp:location.timestamp,
        lat: location.coords.latitude,
        lng: location.coords.longitude,
        accuracy: location.coords.accuracy,
      };
    }

    return null;
  } catch (error) {
    console.warn('[LocationService] Failed to acquire GPS position:', error);
    return null;
  }
};

export const getReadableLocationName = async (lat: number, lng: number): Promise<string> => {
  try {
    const places = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
    if (places && places.length > 0) {
      const p = places[0];
      const locality = p.city || p.subregion || p.district || p.name || 'Local Sector';
      return [locality,p.region].filter(Boolean).join(', ');
    }
  } catch (err) {
    console.debug('[LocationService] Reverse geocode fallback:', err);
  }

  return [lat.toFixed(3),lng.toFixed(3)].join(', ');
};
