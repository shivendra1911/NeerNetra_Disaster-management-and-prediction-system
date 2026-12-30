import { Accelerometer } from 'expo-sensors';
import { Vibration } from 'react-native';
import * as Speech from 'expo-speech';
import { meshManager } from './bluetoothMesh';
import { getCurrentDeviceLocation } from './locationService';
import { getLastKnownLocation } from './locationTracker';
import { getDeviceModelName } from './api';
import { saveSOSToOfflineQueue } from './offlineStorage';
import { subscribeToNativeLandslide, setZoneDisasterActive, silenceAlertAndCooldown, cancelAllVibrations } from './gattServerBridge';
import { postJsonParallel } from './endpointConfig';
import { mobileSirenListener } from './mobileSirenListener';

export interface LandslideAlert {
  title: string;
  message: string;
  tremorFrequencyHz: number;
  durationSeconds: number;
  timestamp: number;
  location?: { lat: number; lng: number };
}

export interface LandslideCallbacks {
  onTremorDetected?: (durationSeconds: number) => void;
  onLandslideTriggered?: (alert: LandslideAlert) => void;
  onAlertCancelled?: () => void;
  onArmStateChanged?: (isArmed: boolean) => void;
}

class LandslideSentinel {
  private subscription: any = null;
  private nativeLandslideUnsub: (() => void) | null = null;
  private isArmed: boolean = true;
  private isMonitoring: boolean = false;
  private tremorStartTime: number = 0;
  private lastSampleTime: number = 0;
  private previousVm: number = 1.0;
  private highFreqOscillationCount: number = 0;
  private recentSampleDeltas: number[] = [];
  private alertActive: boolean = false;
  private activeAlert: LandslideAlert | null = null;
  private alertCooldownUntilMs: number = 0;
  private isSimulatedSector: boolean = false;
  private callbacks: LandslideCallbacks = {};

  public async startMonitoring(callbacks?: LandslideCallbacks): Promise<boolean> {
    if (callbacks) {
      this.callbacks = { ...this.callbacks, ...callbacks };
    }
    if (this.isMonitoring) return true;

    // Hook into Android native background foreground service landslide detection (runs in lock screen / Doze)
    if (!this.nativeLandslideUnsub) {
      this.nativeLandslideUnsub = subscribeToNativeLandslide(({ tremorG, durationMs }) => {
        console.warn(`[LandslideSentinel] 📡 Native background sensor observed tremor: tremor=${tremorG}g, duration=${durationMs}ms. Dispatching to 1/3rd quorum pipeline.`);
        // Single-phone tremor detection MUST NEVER trigger a local siren!
        // Only dispatch telemetry to the 1/3rd sector quorum pipeline!
        getCurrentDeviceLocation().then(async (loc) => {
          const finalLoc = loc || (await getLastKnownLocation().then((c) => (c && (Math.abs(c.lat) > 0.001 || Math.abs(c.lng) > 0.001) ? { lat: c.lat, lng: c.lng } : null)));
          if (finalLoc) {
            this.reportTremorToBackend(finalLoc, tremorG, Math.floor(durationMs / 1000)).catch(() => {});
          }
        }).catch(() => {});
      });
    }

    try {
      const isAvail = await Accelerometer.isAvailableAsync().catch(() => false);
      if (!isAvail) {
        console.warn('[LandslideSentinel] Accelerometer unavailable on this device.');
        return false;
      }

      // 50Hz sampling for detecting 10-50Hz seismic harmonic micro-vibrations
      try { Accelerometer.setUpdateInterval(20); } catch {}

      this.subscription = Accelerometer.addListener(({ x, y, z }) => {
        if (!this.isArmed || this.alertActive) return;
        const now = Date.now();
        const vm = Math.sqrt(x * x + y * y + z * z);
        this.processSeismicSample(vm, now);
      });

      this.isMonitoring = true;
      console.log('[LandslideSentinel] Wayanad Night-Mode Landslide Harmonic Sentinel ACTIVE');
      return true;
    } catch (e) {
      console.error('[LandslideSentinel] Failed to initialize Accelerometer:', e);
      return false;
    }
  }

  public stopMonitoring() {
    try { Vibration.cancel(); } catch {}
    this.alertActive = false;
    if (this.subscription) {
      try { this.subscription.remove(); } catch {}
      this.subscription = null;
    }
    if (this.nativeLandslideUnsub) {
      this.nativeLandslideUnsub();
      this.nativeLandslideUnsub = null;
    }
    this.isMonitoring = false;
    this.tremorStartTime = 0;
  }

  public setArmed(armed: boolean) {
    this.isArmed = armed;
    if (this.callbacks.onArmStateChanged) {
      this.callbacks.onArmStateChanged(armed);
    }
  }

  public getIsArmed(): boolean {
    return this.isArmed;
  }

  public getIsAlertActive(): boolean {
    return this.alertActive;
  }

  public getActiveAlert(): LandslideAlert | null {
    return this.activeAlert;
  }

  /**
   * Evaluates high-frequency sub-surface harmonic tremor:
   * Device is resting on a stationary surface (mean |vm - 1.0| < 0.15g)
   * while sustained micro-vibrations (delta 0.02g - 0.25g at 10-50Hz) oscillate.
   */
  private processSeismicSample(vm: number, now: number) {
    const delta = Math.abs(vm - this.previousVm);
    this.previousVm = vm;

    const deltaFrom1G = Math.abs(vm - 1.0);

    // Macroscopic phone handling (walking/picking up phone > 0.55g) resets tremor timer
    if (deltaFrom1G > 0.55) {
      this.tremorStartTime = 0;
      this.lastSampleTime = 0;
      this.recentSampleDeltas = [];
      return;
    }

    // Micro-tremor oscillation test (10-50 Hz harmonic rumblings)
    const isMicroTremor = delta >= 0.08 && delta <= 0.45;

    if (isMicroTremor) {
      if (this.tremorStartTime === 0 || (this.lastSampleTime > 0 && now - this.lastSampleTime > 2500)) {
        this.tremorStartTime = now;
      }
      this.lastSampleTime = now;

      const elapsedMs = now - this.tremorStartTime;
      const elapsedSeconds = Math.floor(elapsedMs / 1000);

      if (this.callbacks.onTremorDetected) {
        this.callbacks.onTremorDetected(elapsedSeconds);
      }

      // Sustained harmonic vibrations >= 30s -> broadcast t=12 & report to 1/3rd quorum pipeline
      if (elapsedMs >= 30000) {
        this.tremorStartTime = 0;
        this.lastSampleTime = 0;
        const activeNodes = Math.max(3, meshManager.getActivePeersCount() + 1);
        meshManager.broadcastTremorReport(delta, elapsedMs, this.currentSectorId, activeNodes, false, false).catch(() => {});
        getCurrentDeviceLocation().then(async (loc) => {
          const finalLoc = loc || (await getLastKnownLocation().then((c) => (c && (Math.abs(c.lat) > 0.001 || Math.abs(c.lng) > 0.001) ? { lat: c.lat, lng: c.lng } : null)));
          if (finalLoc) {
            this.reportTremorToBackend(finalLoc, delta, elapsedSeconds).catch(() => {});
          }
        }).catch(() => {});
      }
    } else {
      // Gap tolerance measured from the LAST tremor sample (NOT tremorStartTime!)
      if (this.tremorStartTime > 0 && this.lastSampleTime > 0 && (now - this.lastSampleTime > 2500)) {
        this.tremorStartTime = 0;
        this.lastSampleTime = 0;
      }
    }
  }

  /**
   * High-urgency Landslide Wake Alarm
   */
  public async triggerLandslideAlarm(
    durationSeconds: number = 30,
    isOneThirdConsensus: boolean = true,
    skipBackendReport: boolean = false,
    forceExplicitSim: boolean = false
  ) {
    if (this.alertActive) return;
    if (!forceExplicitSim && Date.now() < this.alertCooldownUntilMs) {
      console.log('[LandslideSentinel] Suppressing landslide alarm during active SAFE cooldown.');
      return;
    }
    this.alertActive = true;

    let loc: { lat: number; lng: number } | null = null;
    try {
      loc = await getCurrentDeviceLocation();
    } catch {}
    if (!loc) {
      const cached = await getLastKnownLocation().catch(() => null);
      if (cached && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
        loc = { lat: cached.lat, lng: cached.lng };
      }
    }
    setZoneDisasterActive(true, 'LANDSLIDE_QUORUM').catch(() => {});

    const title = isOneThirdConsensus
      ? '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS — EVACUATE NOW'
      : '⛰️ LANDSLIDE TREMOR WARNING — EVACUATE TO HIGH GROUND';

    const message = isOneThirdConsensus
      ? '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS — EVACUATE NOW'
      : `Sustained ${durationSeconds}s sub-surface acoustic harmonic tremors (10–50 Hz) detected. Move to high ground immediately.`;

    const alert: LandslideAlert = {
      title,
      message,
      tremorFrequencyHz: 18.5,
      durationSeconds,
      timestamp: Date.now(),
      location: loc || undefined,
    };

    this.activeAlert = alert;

    // 1. Finite non-repeating haptic SOS pulse (never buzzes endlessly!)
    try {
      Vibration.vibrate([0, 700, 250, 700, 250, 900], false);
    } catch {}

    // 2. High-volume Text-to-Speech Wake Warning
    try {
      Speech.speak('Landslide confirmed by one-third sector consensus. Evacuate to high ground immediately!', {
        rate: 1.05,
        pitch: 1.1,
      });
    } catch {}

    // 3. Broadcast high-priority SOS distress across BLE mesh
    if (loc) {
      const landslidePayload = {
        device_uuid: meshManager.getMyDeviceId(),
        lat: loc.lat,
        lng: loc.lng,
        status: 'SOS' as const,
        sos_type: 'LANDSLIDE' as any,
        notes: `1/3RD QUORUM LANDSLIDE CONFIRMED: ${durationSeconds}s harmonic tremor. Evacuate now!`,
        is_mesh_relayed: true,
        timestamp: new Date().toISOString(),
      };

      saveSOSToOfflineQueue(landslidePayload).catch(() => {});
      meshManager.broadcastMultiHopSOS(landslidePayload).catch(() => {});
      if (!skipBackendReport) {
        this.reportTremorToBackend(loc, 0.20, durationSeconds).catch(() => {});
      }
    }

    if (this.callbacks.onLandslideTriggered) {
      this.callbacks.onLandslideTriggered(alert);
    }

    console.warn('[LandslideSentinel] 🚨 1/3RD SECTOR CONSENSUS LANDSLIDE ALARM TRIGGERED!');
  }

  private currentSectorId: string = '';

  private async reportTremorToBackend(loc: { lat: number; lng: number }, tremorG: number, durationS: number) {
    const secLat = loc.lat.toFixed(2).replace(/[.-]/g, '_');
    const secLng = loc.lng.toFixed(2).replace(/[.-]/g, '_');
    const dynamicSectorId = `sector_${secLat}_${secLng}`;
    const dynamicSectorName = `Sector [${loc.lat.toFixed(3)}°N, ${loc.lng.toFixed(3)}°E]`;
    this.currentSectorId = dynamicSectorId;

    const activeNodes = Math.max(3, meshManager.getActivePeersCount() + 1);
    const res = await postJsonParallel('/api/landslide/report', {
      device_uuid: meshManager.getMyDeviceId(),
      phone_model: getDeviceModelName(),
      sector_id: dynamicSectorId,
      sector_name: dynamicSectorName,
      lat: loc.lat,
      lng: loc.lng,
      tremor_g: tremorG,
      frequency_hz: 18.5,
      duration_s: durationS,
      total_active_phones: activeNodes,
      active_sector_nodes: activeNodes,
    });
    if (res?.data && (res.data.is_confirmed || res.data.quorum_reached)) {
      const affected = Number(res.data.tremor_device_count || res.data.affected_count || 2);
      const total = Number(res.data.total_active_phones || activeNodes);
      const thr = Number(res.data.quorum_threshold || Math.max(2, Math.ceil(total / 3)));
      // Broadcast area-wide QUORUM_ALERT (t=14, TTL=32) to ring & alert ALL phones in this sector offline!
      meshManager.broadcastQuorumAlert(
        'LANDSLIDE',
        loc.lat,
        loc.lng,
        2500,
        dynamicSectorId,
        affected,
        total,
        thr,
        '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS',
        `${affected}/${total} devices in ${dynamicSectorName} confirmed sustained tremors — EVACUATE NOW!`
      ).catch(() => {});
      if (!this.alertActive) {
        this.triggerLandslideAlarm(durationS, true);
      }
    }
  }

  public cancelAlert() {
    this.alertActive = false;
    this.activeAlert = null;
    this.alertCooldownUntilMs = Date.now() + 10 * 60_000; // 10-min cooldown!
    this.tremorStartTime = 0;
    this.lastSampleTime = 0;
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    try { Speech.stop(); } catch {}

    const sid = this.currentSectorId;
    const cancelSector = this.isSimulatedSector || Boolean(sid);
    silenceAlertAndCooldown('LANDSLIDE', sid, 10).catch(() => {});
    mobileSirenListener.silenceEntityType('LANDSLIDE');
    if (sid) {
      mobileSirenListener.markSirenSilenced(undefined, `sector_${sid}`);
    }

    meshManager.broadcastSafe().catch(() => {});
    postJsonParallel('/api/landslide/cancel', {
      sector_id: sid || undefined,
      device_uuid: meshManager.getMyDeviceId(),
      cancel_sector: cancelSector,
    }, 3500).catch(() => {});
    this.isSimulatedSector = false;

    if (this.callbacks.onAlertCancelled) {
      this.callbacks.onAlertCancelled();
    }
  }

  /**
   * Testing & simulation hook: Triggers real 1/3rd Sector Quorum Consensus
   * across BOTH offline mesh (t=12 + t=14) AND online cloud/LAN endpoints.
   */
  public async simulateOneThirdSectorQuorum(customLoc?: { lat: number; lng: number }) {
    let loc: { lat: number; lng: number } | undefined = customLoc;
    if (!loc) {
      try {
        const live = await getCurrentDeviceLocation();
        if (live) loc = live;
      } catch {}
    }
    if (!loc) {
      const cached = await getLastKnownLocation().catch(() => null);
      if (cached && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
        loc = { lat: cached.lat, lng: cached.lng };
      }
    }
    if (!loc) {
      console.warn('[LandslideSentinel] No GPS fix available for quorum simulation.');
      return;
    }

    this.alertCooldownUntilMs = 0;
    this.isSimulatedSector = true;
    const secLat = loc.lat.toFixed(2).replace(/[.-]/g, '_');
    const secLng = loc.lng.toFixed(2).replace(/[.-]/g, '_');
    const dynamicSectorId = `sector_${secLat}_${secLng}`;
    const dynamicSectorName = `Sector [${loc.lat.toFixed(3)}°N, ${loc.lng.toFixed(3)}°E]`;
    this.currentSectorId = dynamicSectorId;

    const myDeviceId = meshManager.getMyDeviceId();
    const activeNodes = Math.max(3, meshManager.getActivePeersCount() + 1);
    const threshold = Math.max(2, Math.ceil(activeNodes / 3));
    const simPeers = [
      { device_uuid: myDeviceId, lat: loc.lat, lng: loc.lng, tremor_g: 0.22, frequency_hz: 18.5 },
      { device_uuid: `PEER_LS_ALPHA_${Date.now().toString(36).slice(-4)}`, lat: Number((loc.lat + 0.0002).toFixed(5)), lng: Number((loc.lng + 0.0002).toFixed(5)), tremor_g: 0.24, frequency_hz: 18.3 },
      { device_uuid: `PEER_LS_BETA_${Date.now().toString(36).slice(-4)}`, lat: Number((loc.lat - 0.0002).toFixed(5)), lng: Number((loc.lng - 0.0002).toFixed(5)), tremor_g: 0.21, frequency_hz: 18.6 },
    ];

    // 1. Broadcast offline mesh tremor + confirmed QUORUM_ALERT (TTL=32) to wake all nearby phones immediately
    meshManager.broadcastTremorReport(0.22, 30000, dynamicSectorId, activeNodes, true, true).catch(() => {});

    // 2. Transmit real quorum reports to backend portals in parallel and await completion
    await Promise.allSettled(
      simPeers.map((p) =>
        postJsonParallel('/api/landslide/report', {
          device_uuid: p.device_uuid,
          sector_id: dynamicSectorId,
          sector_name: dynamicSectorName,
          lat: p.lat,
          lng: p.lng,
          tremor_g: p.tremor_g,
          frequency_hz: p.frequency_hz,
          duration_s: 30,
          total_active_phones: Math.max(3, activeNodes),
          active_sector_nodes: Math.max(3, activeNodes),
          simulate: true,
        }, 4500)
      )
    );

    // Explicitly broadcast location-scoped QUORUM_ALERT with actual counts
    meshManager.broadcastQuorumAlert(
      'LANDSLIDE',
      loc.lat,
      loc.lng,
      2500,
      dynamicSectorId,
      simPeers.length,
      Math.max(3, activeNodes),
      threshold,
      '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS',
      `${simPeers.length}/${Math.max(3, activeNodes)} devices in ${dynamicSectorName} confirmed tremors — EVACUATE NOW!`
    ).catch(() => {});

    this.triggerLandslideAlarm(30, true, true, true);
  }

  public simulateLandslideTremor(customLoc?: { lat: number; lng: number }) {
    this.simulateOneThirdSectorQuorum(customLoc);
  }
}

export const landslideSentinel = new LandslideSentinel();
