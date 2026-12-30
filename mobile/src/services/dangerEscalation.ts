import AsyncStorage from '@react-native-async-storage/async-storage';
import { sendSOSPayload } from './api';
import { meshEngine } from './bluetoothMesh';
import { getLastKnownLocation } from './locationTracker';
import { triggerEmergencyVoiceAudio, stopEmergencyVoiceAudio } from './emergencyVoice';
import { motionSafetyDetector } from './motionSafetyDetector';

const SAFE_CONFIRMED_KEY = '@neernetra_safe_confirmed_v1';
const DANGER_TIMER_KEY = '@neernetra_danger_timer_start_v1';
const SAFE_COOLDOWN_MS = 15 * 60 * 1000; // 15-minute grace window after citizen taps SAFE

let countdownInterval: any = null;
let recurringCheckTimeout: any = null;

export const markUserAsSafeConfirmed = async (deviceUuid: string): Promise<void> => {
  try {
    await AsyncStorage.setItem(SAFE_CONFIRMED_KEY, new Date().toISOString());
    await AsyncStorage.removeItem(DANGER_TIMER_KEY);
    stopDangerTimer();
    console.log('[DangerEscalation] Citizen confirmed SAFE. Alert disarmed for 15 minutes.');
  } catch (err) {
    console.error('[DangerEscalation] Error saving safe status:', err);
  }
};

export const isUserSafeConfirmed = async (): Promise<boolean> => {
  try {
    const data = await AsyncStorage.getItem(SAFE_CONFIRMED_KEY);
    if (!data) return false;
    const confirmedTime = new Date(data).getTime();
    const now = Date.now();
    return now - confirmedTime < SAFE_COOLDOWN_MS;
  } catch {
    return false;
  }
};

export const startRedZoneDangerTimer = async (
  deviceUuid: string,
  timeoutSeconds: number = 60,
  onTick?: (remainingSeconds: number) => void,
  onAutoEscalate?: () => void,
  onMotionSafeConfirmed?: () => void,
  force: boolean = false
) => {
  // Always honor an explicit recent "I AM SAFE" tap (never override user dismissal every 60s!)
  const isSafe = await isUserSafeConfirmed();
  if (isSafe && !force) {
    console.log('[DangerEscalation] User confirmed SAFE recently — skipping danger countdown.');
    return;
  }
  if (force && !isSafe) {
    await AsyncStorage.removeItem(SAFE_CONFIRMED_KEY);
  } else if (force && isSafe) {
    return;
  }

  // Trigger audio cue when Red Zone check activates
  triggerEmergencyVoiceAudio();

  // Start touch-free motion & gyroscope monitoring
  motionSafetyDetector.startMonitoring({
    onMotionConfirmed: async () => {
      console.log('[DangerEscalation] Gyro/Motion sensor detected lift gesture — confirming SAFE.');
      await markUserAsSafeConfirmed(deviceUuid);
      if (onMotionSafeConfirmed) {
        onMotionSafeConfirmed();
      }
    },
  });

  let startTime = Date.now();
  await AsyncStorage.setItem(DANGER_TIMER_KEY, startTime.toString());

  if (countdownInterval) clearInterval(countdownInterval);

  countdownInterval = setInterval(async () => {
    const elapsedSeconds = Math.floor((Date.now() - startTime) / 1000);
    const remaining = timeoutSeconds - elapsedSeconds;

    if (onTick) onTick(Math.max(0, remaining));

    if (remaining <= 0) {
      clearInterval(countdownInterval);
      countdownInterval = null;

      console.warn('[DangerEscalation] Unresponsive timeout elapsed — escalating to SOS.');

      const lastLoc = await getLastKnownLocation();
      if (!lastLoc || (Math.abs(lastLoc.lat) < 0.001 && Math.abs(lastLoc.lng) < 0.001)) {
        console.warn('[DangerEscalation] Skipping auto-SOS post: no real GPS fix yet.');
        if (onAutoEscalate) onAutoEscalate();
        return;
      }

      const autoSosPayload = {
        device_uuid: deviceUuid,
        lat: lastLoc.lat,
        lng: lastLoc.lng,
        status: 'SOS' as const,
        sos_type: 'TRAPPED' as const,
        is_mesh_relayed: true,
        notes: 'AUTOMATIC DANGER ESCALATION: Citizen unresponsive after RED ZONE safety check.',
        timestamp: new Date().toISOString(),
      };

      try {
        await (meshEngine as any).broadcastSOS(autoSosPayload);
      } catch {}
      await sendSOSPayload(autoSosPayload);

      if (onAutoEscalate) onAutoEscalate();
    }
  }, 1000);
};

export const stopDangerTimer = () => {
  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }
  if (recurringCheckTimeout) {
    clearTimeout(recurringCheckTimeout);
    recurringCheckTimeout = null;
  }
  stopEmergencyVoiceAudio();
  motionSafetyDetector.stopMonitoring();
};
