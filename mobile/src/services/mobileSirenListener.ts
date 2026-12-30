import { Vibration, Platform } from 'react-native';
import * as Speech from 'expo-speech';
import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getLastKnownLocation } from './locationTracker';
import { cancelAllVibrations } from './gattServerBridge';
import { getPrioritizedEndpoints } from './endpointConfig';

const SILENCED_SIRENS_KEY = '@neernetra_silenced_sirens_v1';
const SIREN_RECENCY_MS = 10 * 60 * 1000;
const ENTITY_SILENCE_COOLDOWN_MS = 15 * 60 * 1000; // 15 min silence after user taps SAFE

let sirenNotificationId: string | null = null;
let webAudioCtx: any = null;
let webOscillator: any = null;
let webWobbleInterval: any = null;
let webAudioUnlocked = false;

// ─── Web Audio Helpers ────────────────────────────────────────────────────────

function unlockWebAudio() {
  if (Platform.OS !== 'web' || typeof window === 'undefined' || webAudioUnlocked) return;
  const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
  if (!AudioContextClass) return;

  const handler = () => {
    if (!webAudioCtx) {
      webAudioCtx = new AudioContextClass();
    }
    if (webAudioCtx.state === 'suspended') {
      webAudioCtx.resume().then(() => {
        webAudioUnlocked = true;
      });
    } else {
      webAudioUnlocked = true;
    }
    document.removeEventListener('click', handler);
    document.removeEventListener('touchstart', handler);
    document.removeEventListener('keydown', handler);
  };

  document.addEventListener('click', handler, { once: true });
  document.addEventListener('touchstart', handler, { once: true });
  document.addEventListener('keydown', handler, { once: true });
}

function startWebSiren() {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  try {
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioContextClass) return;
    if (!webAudioCtx) {
      webAudioCtx = new AudioContextClass();
    }
    if (webAudioCtx.state === 'suspended') {
      webAudioCtx.resume();
    }
    if (webOscillator) {
      try { webOscillator.stop(); webOscillator.disconnect(); } catch {}
      webOscillator = null;
    }
    webOscillator = webAudioCtx.createOscillator();
    const gainNode = webAudioCtx.createGain();

    webOscillator.type = 'sawtooth';
    webOscillator.frequency.setValueAtTime(600, webAudioCtx.currentTime);

    let high = true;
    if (webWobbleInterval) clearInterval(webWobbleInterval);
    webWobbleInterval = setInterval(() => {
      if (!webAudioCtx || !webOscillator) return;
      const targetFreq = high ? 950 : 500;
      try {
        webOscillator.frequency.exponentialRampToValueAtTime(targetFreq, webAudioCtx.currentTime + 0.4);
      } catch {}
      high = !high;
    }, 450);

    gainNode.gain.setValueAtTime(0.35, webAudioCtx.currentTime);
    webOscillator.connect(gainNode);
    gainNode.connect(webAudioCtx.destination);
    webOscillator.start();
  } catch (e) {
    console.warn('[MobileSirenListener] Web Audio oscillator error:', e);
  }
}

function stopWebSiren() {
  if (Platform.OS !== 'web') return;
  try {
    if (webWobbleInterval) {
      clearInterval(webWobbleInterval);
      webWobbleInterval = null;
    }
    if (webOscillator) {
      webOscillator.stop();
      webOscillator.disconnect();
      webOscillator = null;
    }
  } catch {}
}

function postWebNotification(zoneName: string, message: string) {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;
  try {
    if ('Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(`🚨 CIVIL DEFENSE SIREN: ${zoneName}`, {
          body: message || 'Immediate high-ground evacuation ordered by NDRF / SDMA!',
        });
      } else if (Notification.permission !== 'denied') {
        Notification.requestPermission().then((perm) => {
          if (perm === 'granted') {
            new Notification(`🚨 CIVIL DEFENSE SIREN: ${zoneName}`, {
              body: message || 'Immediate high-ground evacuation ordered by NDRF / SDMA!',
            });
          }
        });
      }
    }
  } catch {}
}

// ─── Android Notification Channel ────────────────────────────────────────────

async function setupSirenNotificationChannel() {
  if (Platform.OS !== 'android') return;
  try {
    await Notifications.setNotificationChannelAsync('civil_defense_siren_channel', {
      name: '🚨 CIVIL DEFENSE EMERGENCY SIREN',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 800, 400, 800, 400, 1200],
      lightColor: '#FF0000',
      sound: 'default',
      audioAttributes: {
        usage: Notifications.AndroidAudioUsage.ALARM,
        contentType: Notifications.AndroidAudioContentType.SONIFICATION,
      },
      bypassDnd: true,
      enableLights: true,
      enableVibrate: true,
      showBadge: true,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
  } catch (err) {
    console.warn('[MobileSirenListener] Notification channel setup error:', err);
  }
}

async function postSirenNotification(zoneName: string, message: string) {
  if (Platform.OS === 'web') {
    postWebNotification(zoneName, message);
    return;
  }
  try {
    await setupSirenNotificationChannel();
    sirenNotificationId = await Notifications.scheduleNotificationAsync({
      content: {
        title: '🚨 CIVIL DEFENSE EMERGENCY SIREN ACTIVATED',
        body: `${zoneName}: ${message || 'Immediate high-ground evacuation ordered by NDRF / SDMA! Move to safe haven now.'}`,
        data: { isSiren: true, zoneName, message },
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.MAX,
        sticky: true,
        color: '#dc2626',
      },
      trigger: null,
    });
  } catch (err) {
    console.warn('[MobileSirenListener] Notification post error:', err);
  }
}

async function dismissSirenNotification() {
  if (Platform.OS === 'web') return;
  try {
    if (sirenNotificationId) {
      await Notifications.dismissNotificationAsync(sirenNotificationId);
      sirenNotificationId = null;
    }
    await Notifications.dismissAllNotificationsAsync();
  } catch (err) {
    console.warn('[MobileSirenListener] Notification dismiss error:', err);
  }
}

export interface MobileSirenEvent {
  active: boolean;
  message?: string;
  zoneName?: string;
  authorizedBy?: string;
  dispatchedAt?: string;
}

type SirenCallback = (event: MobileSirenEvent) => void;

class MobileSirenListener {
  private timer: any = null;
  private isAlarmActive: boolean = false;
  private lastProcessedTimestamp: string = '';
  private processedSirenTimestamps: Set<string> = new Set();
  private silencedSirenTimestamps: Set<string> = new Set();
  private silencedEntityUntil: Map<string, number> = new Map();
  private lastActiveEntityKey: string = '';
  private callback: SirenCallback | null = null;
  private speechInterval: any = null;

  constructor() {
    this.loadSilencedState();
  }

  private isEntitySilenced(key?: string): boolean {
    if (!key) return false;
    const until = this.silencedEntityUntil.get(key);
    if (!until) return false;
    if (Date.now() < until) return true;
    this.silencedEntityUntil.delete(key);
    return false;
  }

  private async loadSilencedState() {
    try {
      const stored = await AsyncStorage.getItem(SILENCED_SIRENS_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          this.silencedSirenTimestamps = new Set(parsed);
        }
      }
    } catch {}
  }

  public start(callback: SirenCallback) {
    this.callback = callback;
    if (this.timer) clearInterval(this.timer);

    if (Platform.OS === 'web') {
      unlockWebAudio();
    }

    this.checkSirenStatus();

    // Poll every 10 seconds (calm quota-friendly & battery-safe!)
    this.timer = setInterval(() => {
      this.checkSirenStatus();
    }, 10000);

    console.log('[MobileSirenListener] ✅ Emergency siren listener active (10s).');
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.silenceAlarm(false);
  }

  private async checkSirenStatus() {
    const endpoints = getPrioritizedEndpoints();
    try {
      // 1. Check Web Portal Command Siren Dispatches (/api/mobile/siren-dispatch)
      for (const base of endpoints) {
        try {
          const controller = new AbortController();
          const tId = setTimeout(() => controller.abort(), 2500);
          const portalRes = await fetch(`${base}/api/mobile/siren-dispatch`, { signal: controller.signal });
          clearTimeout(tId);
          if (portalRes.ok) {
            const portalData = await portalRes.json();
            if (portalData.is_siren_active_on_mobile && portalData.active_dispatches && portalData.active_dispatches.length > 0) {
              const candidates = [
                ...(portalData.latest_dispatch ? [portalData.latest_dispatch] : []),
                ...portalData.active_dispatches,
              ];
              for (const activeDispatch of candidates) {
                const createdAt = activeDispatch.dispatched_at || '';
                const zoneKey = `zone_${activeDispatch.zone_id || ''}`;
                const sirenId = `siren_${activeDispatch.zone_id}_${createdAt}`;
                if (
                  !this.silencedSirenTimestamps.has(createdAt) &&
                  !this.silencedSirenTimestamps.has(sirenId) &&
                  !this.isEntitySilenced(zoneKey)
                ) {
                  const sirenAge = Date.now() - new Date(createdAt).getTime();
                  if (sirenAge < SIREN_RECENCY_MS) {
                    if (!this.processedSirenTimestamps.has(createdAt) && !this.processedSirenTimestamps.has(sirenId)) {
                      this.processedSirenTimestamps.add(createdAt);
                      this.processedSirenTimestamps.add(sirenId);
                      this.lastProcessedTimestamp = createdAt;
                      this.lastActiveEntityKey = zoneKey;
                      this.triggerAlarm(
                        activeDispatch.emergency_message || '🚨 EMERGENCY CIVIL DEFENSE ALARM ACTIVATED! Evacuate immediately uphill!',
                        activeDispatch.zone_name || 'Emergency Zone',
                        activeDispatch.authorized_by || 'NDRF / SDMA Command',
                        createdAt
                      );
                      return;
                    }
                  }
                }
              }
            } else if (this.isAlarmActive && portalData.status === 'success' && (!portalData.active_dispatches || portalData.active_dispatches.length === 0)) {
              this.silenceAlarm(false);
            }
            break;
          }
        } catch {}
      }

      // 2. Check Landslide 1/3rd Quorum Sectors (respecting silenced sector cooldown!)
      for (const base of endpoints) {
        try {
          const controller = new AbortController();
          const tId = setTimeout(() => controller.abort(), 2500);
          const bRes = await fetch(`${base}/api/landslide/active-sectors`, { signal: controller.signal });
          clearTimeout(tId);
          if (bRes.ok) {
            const bData = await bRes.json();
            const confirmedSector = (bData.sectors || []).find((s: any) => s.status === 'CONFIRMED_LANDSLIDE');
            if (confirmedSector) {
              const secKey = `sector_${confirmedSector.sector_id}`;
              const bCreatedAt = confirmedSector.confirmed_at || confirmedSector.last_report_at || secKey;
              if (
                !this.processedSirenTimestamps.has(bCreatedAt) &&
                !this.silencedSirenTimestamps.has(bCreatedAt) &&
                !this.isEntitySilenced(secKey) &&
                !this.isEntitySilenced('TYPE_LANDSLIDE')
              ) {
                this.processedSirenTimestamps.add(bCreatedAt);
                this.lastProcessedTimestamp = bCreatedAt;
                this.lastActiveEntityKey = secKey;
                this.triggerAlarm(
                  '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS — EVACUATE NOW',
                  confirmedSector.sector_name || 'Landslide Danger Sector',
                  '1/3rd Sector Quorum Consensus',
                  bCreatedAt
                );
                return;
              }
            }
            break;
          }
        } catch {}
      }

      // 3. Check Structural Collapse Quorum Clusters (respecting silenced cluster cooldown!)
      for (const base of endpoints) {
        try {
          const controller = new AbortController();
          const tId = setTimeout(() => controller.abort(), 2500);
          const cRes = await fetch(`${base}/api/collapse/active-clusters`, { signal: controller.signal });
          clearTimeout(tId);
          if (cRes.ok) {
            const cData = await cRes.json();
            const confirmedCluster = (cData.clusters || []).find((c: any) => c.status === 'CONFIRMED_COLLAPSE');
            if (confirmedCluster) {
              const clpKey = `cluster_${confirmedCluster.cluster_id}`;
              const cCreatedAt = confirmedCluster.first_detected_at || confirmedCluster.last_report_at || clpKey;
              if (
                !this.processedSirenTimestamps.has(cCreatedAt) &&
                !this.silencedSirenTimestamps.has(cCreatedAt) &&
                !this.isEntitySilenced(clpKey) &&
                !this.isEntitySilenced('TYPE_COLLAPSE')
              ) {
                this.processedSirenTimestamps.add(cCreatedAt);
                this.lastProcessedTimestamp = cCreatedAt;
                this.lastActiveEntityKey = clpKey;
                this.triggerAlarm(
                  '🏛️ STRUCTURAL COLLAPSE CONFIRMED — EVACUATE VICINITY',
                  confirmedCluster.area_name || 'Structural Collapse Vicinity',
                  'Structural Collapse Quorum Engine',
                  cCreatedAt
                );
                return;
              }
            }
            break;
          }
        } catch {}
      }
    } catch {}
  }

  private triggerAlarm(message: string, zoneName: string, authorizedBy: string, dispatchedAt: string) {
    this.isAlarmActive = true;
    console.log('[MobileSirenListener] 🚨 CIVIL DEFENSE SIREN SOUNDING ON DEVICE!', zoneName);

    postSirenNotification(zoneName, message);
    if (Platform.OS === 'web') {
      startWebSiren();
    }

    // Finite non-repeating vibration pattern (never buzzes endlessly!)
    try {
      Vibration.vibrate([0, 600, 300, 600, 300, 900], false);
    } catch {}

    const speakAlert = () => {
      try {
        Speech.speak(
          'Emergency Alert! Civil defense siren activated for ' +
            zoneName +
            '. Move uphill to high ground immediately!',
          { rate: 1.0, pitch: 1.15 }
        );
      } catch {}
    };

    speakAlert();
    if (this.speechInterval) clearInterval(this.speechInterval);
    // Speak at most twice (never nag forever if dismissed/unseen)
    let speakCount = 1;
    this.speechInterval = setInterval(() => {
      if (speakCount >= 2 || !this.isAlarmActive) {
        if (this.speechInterval) {
          clearInterval(this.speechInterval);
          this.speechInterval = null;
        }
        return;
      }
      speakCount += 1;
      speakAlert();
    }, 10000);

    if (this.callback) {
      this.callback({
        active: true,
        message,
        zoneName,
        authorizedBy,
        dispatchedAt,
      });
    }
  }

  public async markSirenSilenced(dispatchedAt?: string, entityKey?: string) {
    const now = Date.now();
    const until = now + ENTITY_SILENCE_COOLDOWN_MS;
    if (dispatchedAt) {
      this.silencedSirenTimestamps.add(dispatchedAt);
    }
    if (this.lastProcessedTimestamp) {
      this.silencedSirenTimestamps.add(this.lastProcessedTimestamp);
    }
    if (entityKey) {
      this.silencedEntityUntil.set(entityKey, until);
    }
    if (this.lastActiveEntityKey) {
      this.silencedEntityUntil.set(this.lastActiveEntityKey, until);
    }
    try {
      await AsyncStorage.setItem(
        SILENCED_SIRENS_KEY,
        JSON.stringify(Array.from(this.silencedSirenTimestamps).slice(-80))
      );
    } catch {}
    this.silenceAlarm(false);
  }

  public silenceEntityType(alertType: 'COLLAPSE' | 'LANDSLIDE') {
    this.silencedEntityUntil.set(`TYPE_${alertType}`, Date.now() + ENTITY_SILENCE_COOLDOWN_MS);
    this.silenceAlarm(false);
  }

  public silenceAlarm(markAsAcknowledged: boolean = true) {
    this.isAlarmActive = false;
    if (this.lastProcessedTimestamp) {
      this.silencedSirenTimestamps.add(this.lastProcessedTimestamp);
      try {
        AsyncStorage.setItem(
          SILENCED_SIRENS_KEY,
          JSON.stringify(Array.from(this.silencedSirenTimestamps))
        ).catch(() => {});
      } catch {}
    }
    console.log('[MobileSirenListener] Siren silenced by citizen.');

    stopWebSiren();
    dismissSirenNotification();

    try {
      Vibration.cancel();
      cancelAllVibrations().catch(() => {});
    } catch {}

    if (this.speechInterval) {
      clearInterval(this.speechInterval);
      this.speechInterval = null;
    }

    try {
      Speech.stop();
    } catch {}

    if (this.callback) {
      this.callback({ active: false });
    }
  }
}

export const mobileSirenListener = new MobileSirenListener();
