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

    // Push to HTTPS portal only (no dead Supabase DNS or hardcoded dev LAN IPs in production)
    const syncEndpoints = Array.from(
      new Set([
        BASE_URL.replace(/\/+$/, ''),
        'https://data-sih-three.vercel.app',
      ])
    ).map((b) => `${b}/api/location/sync`);

    for (const url of syncEndpoints) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);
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
let emergencyWatchSub: Location.LocationSubscription | null = null;
let emergencyInFlight = false;
let emergencyActiveDevice: string | null = null;
let emergencyReason = 'SOS_LIVE_TRACK';
let latestEmergencyFix: {
  lat: number;
  lng: number;
  altitude: number | null;
  accuracy: number | null;
  speed: number | null;
  timestamp: number;
  dirty: boolean;
} | null = null;
let lastEmergencyPushAtMs = 0;

/**
 * Adaptive 500 ms Emergency Live Telemetry Stream (ONLY runs during active SOS / siren / red-zone).
 * - Uses Location.watchPositionAsync({ accuracy: High, timeInterval: 500, distanceInterval: 0 })
 *   so consumer Android GPS chips emit at their maximum native rate (~1 Hz) without piling up
 *   overlapping getCurrentPositionAsync calls.
 * - Flushes at up to 500 ms whenever a fresh GPS fix arrives (or a 2 s keepalive heartbeat when
 *   stationary) with a strict in-flight lock so requests never overlap.
 * - Stops immediately when the citizen marks safe or the emergency clears.
 */
export const start5SecDisasterLocationStream = (
  deviceUuid: string,
  reason: string = 'SOS_LIVE_TRACK'
) => {
  if (highFrequencyDisasterTimer && emergencyActiveDevice === deviceUuid) {
    emergencyReason = reason;
    return;
  }
  stop5SecDisasterLocationStream();
  emergencyActiveDevice = deviceUuid;
  emergencyReason = reason;
  lastEmergencyPushAtMs = 0;
  console.log('[LocationTracker] Starting adaptive 500ms Emergency GPS Telemetry Stream:', reason);

  const seedFromLastKnown = async () => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted' || emergencyActiveDevice !== deviceUuid) return;

      const last = await Location.getLastKnownPositionAsync({ maxAge: 60000, requiredAccuracy: 100 });
      if (
        last?.coords &&
        !last.mocked &&
        Math.abs(Date.now() - last.timestamp) < 90000 &&
        (Math.abs(last.coords.latitude) > 0.001 || Math.abs(last.coords.longitude) > 0.001)
      ) {
        latestEmergencyFix = {
          lat: last.coords.latitude,
          lng: last.coords.longitude,
          altitude: last.coords.altitude ?? null,
          accuracy: last.coords.accuracy ?? null,
          speed: last.coords.speed ?? null,
          timestamp: last.timestamp,
          dirty: true,
        };
        setNativeLocalLocation(
          last.coords.latitude,
          last.coords.longitude,
          last.coords.accuracy ?? 999,
          last.timestamp
        ).catch(() => {});
      }

      const sub = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: 500,
          distanceInterval: 0,
        },
        (loc) => {
          if (emergencyActiveDevice !== deviceUuid) return;
          if (!loc?.coords || loc.mocked) return;
          const { latitude, longitude, altitude, accuracy, speed } = loc.coords;
          if (Math.abs(latitude) <= 0.001 && Math.abs(longitude) <= 0.001) return;
          latestEmergencyFix = {
            lat: latitude,
            lng: longitude,
            altitude: altitude ?? null,
            accuracy: accuracy ?? null,
            speed: speed ?? null,
            timestamp: loc.timestamp || Date.now(),
            dirty: true,
          };
          setNativeLocalLocation(latitude, longitude, accuracy ?? 999, loc.timestamp || Date.now()).catch(() => {});
        }
      );

      if (emergencyActiveDevice !== deviceUuid) {
        sub.remove();
        return;
      }
      emergencyWatchSub = sub;
    } catch (err) {
      console.debug('[LocationTracker] Emergency watch setup warning:', err);
    }
  };

  const pushTick = async () => {
    if (emergencyInFlight || !emergencyActiveDevice) return;
    let fix = latestEmergencyFix;
    if (!fix) {
      const cached = await getLastKnownLocation();
      const cachedMs = cached ? Date.parse(cached.last_synced_at) : 0;
      if (
        cached &&
        Number.isFinite(cachedMs) &&
        Math.abs(Date.now() - cachedMs) < 90000 &&
        (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)
      ) {
        fix = {
          lat: cached.lat,
          lng: cached.lng,
          altitude: cached.altitude ?? null,
          accuracy: cached.accuracy ?? null,
          speed: null,
          timestamp: cachedMs,
          dirty: true,
        };
        latestEmergencyFix = fix;
      } else {
        return;
      }
    }

    const nowMs = Date.now();
    // Push on every fresh GPS fix (up to 500ms cadence), or 2s keepalive while stationary in SOS
    if (!fix.dirty && nowMs - lastEmergencyPushAtMs < 2000) return;

    emergencyInFlight = true;
    const sentFixTime = fix.timestamp;
    fix.dirty = false;
    lastEmergencyPushAtMs = nowMs;
    try {
      await sendHighFrequencyTelemetry({
        device_uuid: deviceUuid,
        lat: fix.lat,
        lng: fix.lng,
        altitude: fix.altitude,
        accuracy: fix.accuracy,
        speed: fix.speed,
        phone_model: getDeviceModelName(),
        status: 'SOS_STREAM',
        sos_type: emergencyReason,
        timestamp: new Date(sentFixTime).toISOString(),
      });
    } catch (err) {
      if (latestEmergencyFix && latestEmergencyFix.timestamp === sentFixTime) {
        latestEmergencyFix.dirty = true;
      }
      console.debug('[LocationTracker] 500ms stream cycle error:', err);
    } finally {
      emergencyInFlight = false;
    }
  };

  seedFromLastKnown();
  pushTick();
  highFrequencyDisasterTimer = setInterval(pushTick, 500);
};

export const stop5SecDisasterLocationStream = () => {
  emergencyActiveDevice = null;
  if (highFrequencyDisasterTimer) {
    clearInterval(highFrequencyDisasterTimer);
    highFrequencyDisasterTimer = null;
    console.log('[LocationTracker] Adaptive 500ms Emergency GPS Telemetry Stream stopped.');
  }
  if (emergencyWatchSub) {
    try {
      emergencyWatchSub.remove();
    } catch {}
    emergencyWatchSub = null;
  }
  latestEmergencyFix = null;
  emergencyInFlight = false;
  lastEmergencyPushAtMs = 0;
};

export const startEmergencyLiveLocationStream = start5SecDisasterLocationStream;
export const stopEmergencyLiveLocationStream = stop5SecDisasterLocationStream;
