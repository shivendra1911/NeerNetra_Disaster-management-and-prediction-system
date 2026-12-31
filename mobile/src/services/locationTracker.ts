import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import { LocationSyncPayload } from '../types';
import { getDeviceModelName, sendHighFrequencyTelemetry } from './api';
import { setNativeLocalLocation } from './gattServerBridge';

const LAST_KNOWN_LOCATION_KEY = '@neernetra_last_known_location_v1';
const BASE_URL = process.env.EXPO_PUBLIC_API_URL || 'https://data-sih-three.vercel.app';

let locationIntervalTimer: any = null;

export const saveLastKnownLocation = async (payload: LocationSyncPayload): Promise<void> => {
  try {
    await AsyncStorage.setItem(LAST_KNOWN_LOCATION_KEY, JSON.stringify(payload));
    console.log('[LocationTracker] Last Known Location saved locally:', payload.lat, payload.lng, payload.last_synced_at);
  } catch (err) {
    console.error('[LocationTracker] Failed to save last known location:', err);
  }
};

export const getLastKnownLocation = async (): Promise<LocationSyncPayload | null> => {
  try {
    const data = await AsyncStorage.getItem(LAST_KNOWN_LOCATION_KEY);
    if (!data) return null;
    return JSON.parse(data) as LocationSyncPayload;
  } catch (err) {
    console.error('[LocationTracker] Failed to fetch last known location:', err);
    return null;
  }
};

export const syncCurrentLocationToBackend = async (deviceUuid: string, zoneId: string = 'local_sector'): Promise<boolean> => {
  try {
    let lat: number | null = null;
    let lng: number | null = null;
    let altitude: number | null = null;
    let accuracy: number | null = null;
    let fixTime = 0;

    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status === 'granted') {
      try {
        const lastKnown = await Location.getLastKnownPositionAsync({maxAge:60000,requiredAccuracy:100});
        if (lastKnown?.coords && !lastKnown.mocked && Math.abs(Date.now()-lastKnown.timestamp)<90000 && (Math.abs(lastKnown.coords.latitude) > 0.001 || Math.abs(lastKnown.coords.longitude) > 0.001)) {
          lat = lastKnown.coords.latitude;
          lng = lastKnown.coords.longitude;
          altitude = lastKnown.coords.altitude;
          accuracy = lastKnown.coords.accuracy;
          fixTime = lastKnown.timestamp;
        }
      } catch {}
      try {
        const freshPromise = Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000));
        const currentPos: any = await Promise.race([freshPromise, timeoutPromise]);
        if (currentPos?.coords && !currentPos.mocked && Math.abs(Date.now()-currentPos.timestamp)<90000 && (Math.abs(currentPos.coords.latitude) > 0.001 || Math.abs(currentPos.coords.longitude) > 0.001)) {
          lat = currentPos.coords.latitude;
          lng = currentPos.coords.longitude;
          altitude = currentPos.coords.altitude;
          accuracy = currentPos.coords.accuracy;
          fixTime = currentPos.timestamp;
        }
      } catch {}
    }

    if (lat === null || lng === null) {
      const cached = await getLastKnownLocation();
      if (cached && Math.abs(Date.now()-Date.parse(cached.last_synced_at))<60000 && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
        lat = cached.lat;
        lng = cached.lng;
        altitude = cached.altitude ?? null;
        accuracy = cached.accuracy ?? null;
        fixTime=Date.parse(cached.last_synced_at);
      } else {
        console.warn('[LocationTracker] No valid GPS fix yet; skipping sync rather than sending fake coordinates.');
        return false;
      }
    }

    const phoneModel = getDeviceModelName();

    const payload: LocationSyncPayload = {
      device_uuid: deviceUuid,
      lat,
      lng,
      altitude,
      accuracy,
      battery_level: null,
      last_synced_at: new Date(fixTime).toISOString(),
      zone_id: zoneId,
    };

    // Save locally as last known location + keep native 24/7 DTN & quorum engine GPS fresh!
    await saveLastKnownLocation(payload);
    setNativeLocalLocation(lat, lng, accuracy ?? 999, fixTime).catch(() => {});

    // Parallel push to Supabase Cloud and local/cloud web endpoints
    const SUPABASE_REST_URL = 'https://nratutjgjodkbysxyxem.supabase.co/rest/v1';
    const SUPABASE_ANON_KEY = 'sb_publishable_sqCaR-QnTPSE2PVW3FmCtg_AKwBWJpN';

    const syncEndpoints = [
      'https://data-sih-three.vercel.app/api/location/sync',
      `${BASE_URL}/api/location/sync`,
      'http://192.168.31.205:3000/api/location/sync',
      'http://127.0.0.1:3000/api/location/sync',
    ];

    await Promise.allSettled([
      // 1. Supabase Cloud push (non-blocking, 1500ms timeout)
      (async () => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 1500);
          await fetch(`${SUPABASE_REST_URL}/sos_alerts`, {
            method: 'POST',
            headers: {
              apikey: SUPABASE_ANON_KEY,
              Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
              'Content-Type': 'application/json',
              Prefer: 'return=minimal',
            },
            signal: controller.signal,
            body: JSON.stringify([
              {
                device_id: deviceUuid,
                lat,
                lng,
                sos_type: 'CHECKIN',
                status: 'LOCATION_TRACKING',
                battery_level: payload.battery_level ?? null,
                notes: `${phoneModel} | Periodic live GPS location check-in`,
              },
            ]),
          });
          clearTimeout(timeoutId);
        } catch {}
      })(),

      // 2. Gateway API push to local/Wi-Fi/Vercel web portal
      (async () => {
        for (const url of syncEndpoints) {
          try {
            const controller = new AbortController();
            const isCloud = url.startsWith('https://');
            const timeoutId = setTimeout(() => controller.abort(), isCloud ? 3500 : 1200);
            const response = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                ...payload,
                notes: `${phoneModel} | Periodic live GPS location check-in`,
              }),
            });
            clearTimeout(timeoutId);
            if (response.ok) {
              console.log('[LocationTracker] Location sync reached gateway:', url);
              break;
            }
          } catch {}
        }
      })(),
    ]);

    return true;
  } catch (err) {
    console.warn('[LocationTracker] Location sync deferred (offline/network timeout). Saved to local cache.');
    return false;
  }
};

export const start5MinPeriodicLocationTracker = (deviceUuid: string, zoneId: string = 'local_sector') => {
  if (locationIntervalTimer) {
    clearInterval(locationIntervalTimer);
  }

  // Sync immediately on launch
  syncCurrentLocationToBackend(deviceUuid, zoneId);

  // Sync every 60 seconds (1 minute) for live active citizen presence
  const ONE_MINUTE_MS = 60 * 1000;
  locationIntervalTimer = setInterval(() => {
    console.log('[LocationTracker] Executing 60-second periodic location sync routine...');
    syncCurrentLocationToBackend(deviceUuid, zoneId);
  }, ONE_MINUTE_MS);

  console.log('[LocationTracker] 60-Second background periodic location sync active.');
};

export const stopPeriodicLocationTracker = () => {
  if (locationIntervalTimer) {
    clearInterval(locationIntervalTimer);
    locationIntervalTimer = null;
  }
};

let highFrequencyDisasterTimer: any = null;

export const start5SecDisasterLocationStream = (deviceUuid: string) => {
  if (highFrequencyDisasterTimer) return;
  console.log('[LocationTracker] 🔴 Starting 5-Second Disaster GPS Telemetry Stream...');
  
  const pushLocationBreadcrumb = async () => {
    try {
      let lat: number | null = null;
      let lng: number | null = null;
      let altitude: number | null = null;
      let accuracy: number | null = null;
    let fixTime = 0;
      let speed: number | null = null;

      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status === 'granted') {
        try {
          const lastLoc = await Location.getLastKnownPositionAsync({maxAge:60000,requiredAccuracy:100});
          if (lastLoc?.coords && !lastLoc.mocked && Math.abs(Date.now()-lastLoc.timestamp)<90000 && (Math.abs(lastLoc.coords.latitude) > 0.001 || Math.abs(lastLoc.coords.longitude) > 0.001)) {
            lat = lastLoc.coords.latitude;
            lng = lastLoc.coords.longitude;
            altitude = lastLoc.coords.altitude;
            accuracy = lastLoc.coords.accuracy;
          fixTime = lastLoc.timestamp;
            speed = lastLoc.coords.speed;
          }
        } catch {}

        try {
          const freshPromise = Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });
          const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500));
          const fresh: any = await Promise.race([freshPromise, timeoutPromise]);
          if (fresh?.coords && !fresh.mocked && Math.abs(Date.now()-fresh.timestamp)<90000 && (Math.abs(fresh.coords.latitude) > 0.001 || Math.abs(fresh.coords.longitude) > 0.001)) {
            lat = fresh.coords.latitude;
            lng = fresh.coords.longitude;
            altitude = fresh.coords.altitude;
            accuracy = fresh.coords.accuracy;
          fixTime = fresh.timestamp;
            speed = fresh.coords.speed;
          }
        } catch {}
      }

      if (lat === null || lng === null) {
        const cached = await getLastKnownLocation();
        if (cached && Math.abs(Date.now()-Date.parse(cached.last_synced_at))<60000 && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
          lat = cached.lat;
          lng = cached.lng;
          altitude = cached.altitude ?? null;
          accuracy = cached.accuracy ?? null;
        fixTime=Date.parse(cached.last_synced_at);
        } else {
          return;
        }
      }

      const phoneModel = getDeviceModelName();

      await sendHighFrequencyTelemetry({
        device_uuid: deviceUuid,
        lat,
        lng,
        altitude,
        accuracy,
        speed,
        phone_model: phoneModel,
        status: 'SOS_STREAM',
        sos_type: 'LOCATION_TRACKING',
        timestamp: new Date(fixTime).toISOString(),
      });
      console.log('[LocationTracker] 📍 5s Breadcrumb sent:', lat, lng, 'Accuracy:', accuracy);
    } catch (err) {
      console.debug('[LocationTracker] 5s stream cycle error:', err);
    }
  };

  pushLocationBreadcrumb();
  highFrequencyDisasterTimer = setInterval(pushLocationBreadcrumb, 5000);
};

export const stop5SecDisasterLocationStream = () => {
  if (highFrequencyDisasterTimer) {
    clearInterval(highFrequencyDisasterTimer);
    highFrequencyDisasterTimer = null;
    console.log('[LocationTracker] 5-Second Disaster GPS Telemetry Stream stopped.');
  }
};
