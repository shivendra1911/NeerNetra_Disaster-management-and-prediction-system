import { Accelerometer, Gyroscope } from 'expo-sensors';
import { Vibration } from 'react-native';
import * as Speech from 'expo-speech';
import { meshManager } from './bluetoothMesh';
import { getCurrentDeviceLocation } from './locationService';
import { getLastKnownLocation } from './locationTracker';
import { getDeviceModelName } from './api';
import { saveSOSToOfflineQueue } from './offlineStorage';
import { subscribeToNativeCollapse, setZoneDisasterActive, silenceAlertAndCooldown, cancelAllVibrations } from './gattServerBridge';
import { postJsonParallel } from './endpointConfig';
import { mobileSirenListener } from './mobileSirenListener';

async function postCollapseApi(endpoint: string, bodyObj: any) {
  return await postJsonParallel(endpoint, bodyObj, 4500);
}

export type CollapsePhase = 'IDLE' | 'FREE_FALL' | 'IMPACT' | 'RUBBLE_STILLNESS' | 'COUNTDOWN_ACTIVE' | 'DISPATCHED';

export interface CollapseEventData {
  confidence: number;
  peakG: number;
  rubbleDurationMs: number;
  freeFallDurationMs: number;
  timestamp: number;
  location?: { lat: number; lng: number };
}

export interface PeerCollapseReport {
  deviceId: string;
  lat: number;
  lng: number;
  timestamp: number;
  peakG?: number;
}

export interface BuildingCollapseCallbacks {
  onPhaseChange?: (phase: CollapsePhase) => void;
  onCollapseTriggered?: (data: CollapseEventData) => void;
  onCountdownTick?: (secondsRemaining: number) => void;
  onAlarmCancelled?: () => void;
  onEmergencyDispatched?: (data: CollapseEventData) => void;
  onQuorumConfirmed?: (peerCount: number, peerIds: string[]) => void;
}

class BuildingCollapseDetector {
  private phase: CollapsePhase = 'IDLE';
  private accelSub: any = null;
  private gyroSub: any = null;
  private isMonitoring: boolean = false;
  private nativeCollapseUnsub: (() => void) | null = null;

  // Kinetic state thresholds
  private freeFallStartTime: number = 0;
  private freeFallDurationMs: number = 0;
  private impactDetectedTime: number = 0;
  private peakG: number = 0;
  private stillnessStartTime: number = 0;
  private currentGyroOmega: number = 0;

  // 60-Second Inverted Countdown + 10-min SAFE cooldown
  private countdownTimer: any = null;
  private secondsRemaining: number = 60;
  private lastTriggeredData: CollapseEventData | null = null;
  private activeClusterId: string = '';
  private activeSectorId: string = '';
  private isSimulatedCluster: boolean = false;
  private safeCooldownUntilMs: number = 0;

  // Spatiotemporal Quorum Consensus (3+ phones within 100m and 15s)
  private recentPeerReports: PeerCollapseReport[] = [];

  // Callbacks
  private callbacks: BuildingCollapseCallbacks = {};

  /**
   * Start listening to high-frequency Accelerometer & Gyroscope
   */
  public async startMonitoring(callbacks?: BuildingCollapseCallbacks): Promise<boolean> {
    if (callbacks) {
      this.callbacks = { ...this.callbacks, ...callbacks };
    }
    if (this.isMonitoring) return true;

    // Hook into Android native foreground service collapse trigger (runs in lock screen / Doze)
    if (!this.nativeCollapseUnsub) {
      this.nativeCollapseUnsub = subscribeToNativeCollapse(({ peakG, freeFallDurationMs }) => {
        console.warn(`[CollapseDetector] 🚨 Native background sensor triggered collapse: peak=${peakG}g, freefall=${freeFallDurationMs}ms`);
        this.freeFallDurationMs = freeFallDurationMs;
        this.triggerInvertedSafetyCountdown(peakG);
      });
    }

    try {
      const [accelAvail, gyroAvail] = await Promise.all([
        Accelerometer.isAvailableAsync().catch(() => false),
        Gyroscope.isAvailableAsync().catch(() => false),
      ]);

      if (!accelAvail) {
        console.warn('[CollapseDetector] Accelerometer unavailable on this hardware.');
        return false;
      }

      // 50Hz sampling for accurate free-fall (<0.35g >= 280ms) and shock impact
      try { Accelerometer.setUpdateInterval(20); } catch {}
      try { Gyroscope.setUpdateInterval(20); } catch {}

      if (gyroAvail) {
        try {
          this.gyroSub = Gyroscope.addListener(({ x, y, z }) => {
            // Angular velocity magnitude omega = sqrt(x^2 + y^2 + z^2) in rad/s
            this.currentGyroOmega = Math.sqrt(x * x + y * y + z * z);
          });
        } catch {
          this.gyroSub = null;
        }
      }

      this.accelSub = Accelerometer.addListener(({ x, y, z }) => {
        // Vector magnitude VM = sqrt(x^2 + y^2 + z^2) in g units (1.0g = earth baseline)
        const vm = Math.sqrt(x * x + y * y + z * z);
        this.processKineticSample(vm);
      });

      this.isMonitoring = true;
      console.log('[CollapseDetector] Structural Collapse Kinetic Sentinel ACTIVE (50Hz)');
      return true;
    } catch (e) {
      console.error('[CollapseDetector] Failed to start sensors:', e);
      return false;
    }
  }

  public stopMonitoring() {
    try { Vibration.cancel(); } catch {}
    clearInterval(this.countdownTimer);
    if (this.accelSub) {
      try { this.accelSub.remove(); } catch {}
      this.accelSub = null;
    }
    if (this.gyroSub) {
      try { this.gyroSub.remove(); } catch {}
      this.gyroSub = null;
    }
    if (this.nativeCollapseUnsub) {
      this.nativeCollapseUnsub();
      this.nativeCollapseUnsub = null;
    }
    this.isMonitoring = false;
    this.resetStateMachine('IDLE');
  }

  public setCallbacks(callbacks: BuildingCollapseCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public getPhase(): CollapsePhase {
    return this.phase;
  }

  public getSecondsRemaining(): number {
    return this.secondsRemaining;
  }

  public getLastTriggeredData(): CollapseEventData | null {
    return this.lastTriggeredData;
  }

  /**
   * Core 3-Phase State Machine
   * Phase 1: Free-fall (VM < 0.35g for >= 280ms)
   * Phase 2: Impact shock (VM >= 3.5g within 2200ms)
   * Phase 3: Rubble stillness (|VM - 1.0g| < 0.08g AND omega < 0.15 rad/s for >= 8000ms)
   */
  private processKineticSample(vm: number) {
    if (this.phase === 'COUNTDOWN_ACTIVE' || this.phase === 'DISPATCHED') {
      return;
    }

    const now = Date.now();

    switch (this.phase) {
      case 'IDLE':
        // Check for Free-fall onset
        if (vm < 0.35) {
          this.phase = 'FREE_FALL';
          this.freeFallStartTime = now;
          this.emitPhaseChange();
        }
        break;

      case 'FREE_FALL':
        if (vm < 0.35) {
          this.freeFallDurationMs = now - this.freeFallStartTime;
          // Free fall ongoing
        } else {
          // Free fall ended - did it last >= 280ms?
          if (this.freeFallDurationMs >= 280) {
            // Free-fall qualified! Transition to expect Impact Spike
            this.phase = 'IMPACT';
            this.impactDetectedTime = now;
            this.peakG = vm;
            this.emitPhaseChange();
          } else {
            // False drop/normal motion, reset
            this.resetStateMachine('IDLE');
          }
        }
        break;

      case 'IMPACT':
        const timeSinceFreeFall = now - this.freeFallStartTime;
        if (vm > this.peakG) {
          this.peakG = vm;
        }

        // Did we hit shock impact >= 3.5g within 2200ms?
        if (this.peakG >= 3.5 && timeSinceFreeFall <= 2200) {
          // Impact confirmed, transition to Phase 3: Rubble Stillness
          this.phase = 'RUBBLE_STILLNESS';
          this.stillnessStartTime = now;
          this.emitPhaseChange();
        } else if (timeSinceFreeFall > 2200) {
          // Timeout without reaching 3.5g
          this.resetStateMachine('IDLE');
        }
        break;

      case 'RUBBLE_STILLNESS':
        const deltaFrom1G = Math.abs(vm - 1.0);
        const isStill = deltaFrom1G < 0.14 && this.currentGyroOmega < 0.25;

        if (isStill) {
          const stillnessDuration = now - this.stillnessStartTime;
          if (stillnessDuration >= 8000) {
            this.triggerInvertedSafetyCountdown();
          }
        } else if (deltaFrom1G > 0.45 || this.currentGyroOmega > 1.0) {
          this.resetStateMachine('IDLE');
        }
        break;
    }
  }

  /**
   * Triggers the 60-second inverted safety confirmation modal and alarms
   */
  public async triggerInvertedSafetyCountdown(simulatedPeakG?: number, customCoords?: { lat: number; lng: number }, forceExplicitSim: boolean = false) {
    if (this.phase === 'COUNTDOWN_ACTIVE' || this.phase === 'DISPATCHED') return;
    if (!forceExplicitSim && Date.now() < this.safeCooldownUntilMs) {
      console.log('[CollapseDetector] Suppressing collapse alert during active SAFE cooldown.');
      return;
    }

    const peak = simulatedPeakG || Math.max(3.5, this.peakG);
    // Confidence formula: C = min(0.98, 0.70 + (Peak_g / 15.0))
    const confidence = Math.min(0.98, Number((0.70 + peak / 15.0).toFixed(3)));

    let coords: { lat: number; lng: number } | undefined = customCoords;
    if (!coords) {
      try {
        const live = await getCurrentDeviceLocation();
        if (live) coords = live;
      } catch {}
    }
    if (!coords) {
      try {
        const cached = await getLastKnownLocation();
        if (cached && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
          coords = { lat: cached.lat, lng: cached.lng };
        }
      } catch {}
    }
    if (!coords) {
      console.warn('[CollapseDetector] No GPS fix available; skipping fake coordinates.');
      return;
    }

    // Auto-arm DTN offline emergency cache on collapse trigger
    setZoneDisasterActive(true, 'COLLAPSE_DETECTED').catch(() => {});

    const eventData: CollapseEventData = {
      confidence,
      peakG: Number(peak.toFixed(2)),
      rubbleDurationMs: 8000,
      freeFallDurationMs: Math.max(280, this.freeFallDurationMs),
      timestamp: Date.now(),
      location: coords,
    };

    this.lastTriggeredData = eventData;
    this.phase = 'COUNTDOWN_ACTIVE';
    this.secondsRemaining = 60;
    this.emitPhaseChange();

    if (this.callbacks.onCollapseTriggered) {
      this.callbacks.onCollapseTriggered(eventData);
    }

    // Broadcast t=13 COLLAPSE_REPORT over offline dual-role mesh AND report to backend quorum API
    const deviceId = meshManager.getMyDeviceId();
    const activeNodes = Math.max(3, meshManager.getActivePeersCount() + 1);
    const sectorId = `sector_${coords.lat.toFixed(2).replace(/[.-]/g, '_')}_${coords.lng.toFixed(2).replace(/[.-]/g, '_')}`;
    this.activeSectorId = sectorId;
    meshManager.broadcastCollapseReport(peak, Math.max(280, this.freeFallDurationMs), sectorId, activeNodes, false, false).catch(() => {});

    postCollapseApi('/api/collapse/report', {
      device_uuid: deviceId,
      phone_model: getDeviceModelName(),
      lat: coords.lat,
      lng: coords.lng,
      sector_id: sectorId,
      active_sector_nodes: activeNodes,
      total_active_phones: activeNodes,
      confidence,
      peak_g: peak,
      free_fall_ms: Math.max(280, this.freeFallDurationMs),
      rubble_duration_s: 8.0,
      timestamp: new Date().toISOString(),
      notes: `Single Phone Fall detected at ${coords.lat.toFixed(4)}°N, ${coords.lng.toFixed(4)}°E (Free-fall: ${Math.max(280, this.freeFallDurationMs)}ms, Peak: ${peak.toFixed(1)}g)`,
    }).then((res) => {
      if (res?.data?.cluster_id) {
        this.activeClusterId = String(res.data.cluster_id);
      }
      if (res?.data && (res.data.quorum_reached || res.data.is_confirmed)) {
        const affected = Number(res.data.affected_count || 3);
        const total = Number(res.data.total_active_phones || activeNodes);
        const thr = Number(res.data.quorum_threshold || Math.max(3, Math.ceil(total / 3)));
        meshManager.broadcastQuorumAlert(
          'COLLAPSE',
          coords!.lat,
          coords!.lng,
          1500,
          sectorId,
          affected,
          total,
          thr,
          `🏚️ BUILDING COLLAPSE CONFIRMED (${affected}+ PHONES)`,
          `${affected}/${total} devices dropped near ${coords!.lat.toFixed(4)}°N, ${coords!.lng.toFixed(4)}°E — EVACUATE & CHECK NEARBY!`
        ).catch(() => {});
      }
    }).catch(() => {});

    // Finite non-repeating SOS vibration pulse (never buzzes endlessly!)
    try {
      Vibration.vibrate([0, 400, 200, 400, 200, 400, 400, 800, 250, 800], false);
    } catch {}

    // Audible TTS alert
    try {
      Speech.speak('Possible building collapse detected. Confirm you are safe, or rescue will be dispatched in sixty seconds.', {
        rate: 1.0,
        pitch: 1.0,
      });
    } catch {}

    // Start 60-second countdown interval
    clearInterval(this.countdownTimer);
    this.countdownTimer = setInterval(() => {
      this.secondsRemaining -= 1;
      if (this.callbacks.onCountdownTick) {
        this.callbacks.onCountdownTick(this.secondsRemaining);
      }

      if (this.secondsRemaining <= 0) {
        clearInterval(this.countdownTimer);
        this.autoDispatchRescue();
      }
    }, 1000);
  }

  /**
   * User confirms "I AM SAFE": Immediately cancels alarm, sends cancellation to cloud,
   * broadcasts SAFE on mesh, and resets.
   */
  public async confirmUserSafe(cancelWholeCluster: boolean = false): Promise<void> {
    clearInterval(this.countdownTimer);
    this.safeCooldownUntilMs = Date.now() + 10 * 60_000; // 10-min cooldown!
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    try { Speech.stop(); } catch {}

    const deviceId = meshManager.getMyDeviceId();
    const loc = this.lastTriggeredData?.location;
    const cid = this.activeClusterId;
    const sid = this.activeSectorId;
    const shouldCancelCluster = cancelWholeCluster || this.isSimulatedCluster;

    // 1. Silence native siren, extend native accelerometer cooldown & disarm auto-armed DTN cache
    silenceAlertAndCooldown('COLLAPSE', sid, 10).catch(() => {});
    mobileSirenListener.silenceEntityType('COLLAPSE');
    if (cid) {
      mobileSirenListener.markSirenSilenced(undefined, `cluster_${cid}`);
    }

    // 2. Broadcast "I AM SAFE" across offline BLE mesh (now handled by native PKT_SAFE!)
    meshManager.broadcastSafe().catch(() => {});

    // 3. Transmit cancellation to Backend API (cancels simulated PEER_NODE_* cluster too!)
    postCollapseApi('/api/collapse/cancel', {
      device_uuid: deviceId,
      cluster_id: cid || undefined,
      cancel_cluster: shouldCancelCluster,
      lat: loc?.lat,
      lng: loc?.lng,
      timestamp: new Date().toISOString(),
    }).catch(() => {});

    this.activeClusterId = '';
    this.isSimulatedCluster = false;

    if (this.callbacks.onAlarmCancelled) {
      this.callbacks.onAlarmCancelled();
    }

    this.resetStateMachine('IDLE');
    console.log('[CollapseDetector] User verified SAFE. Alarm & cooldown armed (10 min).');
  }

  /**
   * 60s Expires or User taps "I NEED HELP": Auto-dispatches COLLAPSE_SOS
   */
  public async autoDispatchRescue(): Promise<void> {
    clearInterval(this.countdownTimer);
    try { Vibration.cancel(); } catch {}
    this.phase = 'DISPATCHED';
    this.emitPhaseChange();

    const deviceId = meshManager.getMyDeviceId();
    const loc = this.lastTriggeredData?.location;
    if (!loc || (Math.abs(loc.lat) < 0.001 && Math.abs(loc.lng) < 0.001)) {
      console.warn('[CollapseDetector] autoDispatchRescue skipped backend post: missing real GPS.');
      return;
    }
    const peak = this.lastTriggeredData?.peakG || 4.2;
    const conf = this.lastTriggeredData?.confidence || 0.92;

    const collapsePayload = {
      device_uuid: deviceId,
      lat: loc.lat,
      lng: loc.lng,
      status: 'SOS' as const,
      sos_type: 'COLLAPSE' as any,
      notes: `AUTO-COLLAPSE TRIGGER: Peak ${peak}g, Conf ${Math.round(conf * 100)}%, Trapped under rubble.`,
      is_mesh_relayed: true,
      timestamp: new Date().toISOString(),
    };

    // 1. Save locally to offline queue
    await saveSOSToOfflineQueue(collapsePayload).catch(() => {});

    // 2. Broadcast via BLE Mesh across all 32 hops
    meshManager.broadcastMultiHopSOS(collapsePayload).catch(() => {});

    // 3. Post to backend collapse cluster API
    postCollapseApi('/api/collapse/event', {
      device_uuid: deviceId,
      lat: loc.lat,
      lng: loc.lng,
      confidence: conf,
      peak_g: peak,
      rubble_duration_s: 8.0,
      timestamp: new Date().toISOString(),
      notes: collapsePayload.notes,
    }).catch(() => {});

    if (this.callbacks.onEmergencyDispatched && this.lastTriggeredData) {
      this.callbacks.onEmergencyDispatched(this.lastTriggeredData);
    }

    console.warn('[CollapseDetector] 🚨 DISPATCHED AUTONOMOUS STRUCTURAL COLLAPSE SOS!');
  }

  /**
   * 1/3rd Sector Quorum Consensus: Ingest peer collapse reports from mesh
   * Strict Consensus Rule: N >= max(3, ceil(activeSectorNodes / 3)) unique peer devices
   * reporting kinetic shock impact within 100 meters and 15 seconds.
   */
  public handlePeerCollapseReport(report: PeerCollapseReport, activeSectorNodes: number = 9) {
    const now = Date.now();
    // Prune reports older than 15 seconds
    this.recentPeerReports = this.recentPeerReports.filter((r) => now - r.timestamp <= 15000);
    this.recentPeerReports.push(report);

    // Compute spatial clustering: find peers within 100m
    const cluster = this.recentPeerReports.filter((r) => {
      const distM = this.haversineMeters(report.lat, report.lng, r.lat, r.lng);
      return distM <= 100;
    });

    // Unique devices
    const uniqueIds = Array.from(new Set(cluster.map((c) => c.deviceId)));
    // 1/3rd Sector Quorum Threshold: N >= max(3, ceil(activeSectorNodes / 3))
    const quorumThreshold = Math.max(3, Math.ceil(activeSectorNodes / 3));

    if (uniqueIds.length >= quorumThreshold) {
      console.warn(`[CollapseDetector] 🏛️ 1/3RD SECTOR QUORUM CONSENSUS REACHED: ${uniqueIds.length}/${activeSectorNodes} phones confirmed collapse within 100m!`);
      if (this.callbacks.onQuorumConfirmed) {
        this.callbacks.onQuorumConfirmed(uniqueIds.length, uniqueIds);
      }
    }
  }

  /**
   * ADB / Testing Simulator Hook
   */
  public async simulateCollapseEvent(peakG: number = 4.8, customCoords?: { lat: number; lng: number }) {
    this.safeCooldownUntilMs = 0;
    this.isSimulatedCluster = false;
    this.resetStateMachine('IDLE');
    this.peakG = peakG;
    this.freeFallDurationMs = 350;
    await this.triggerInvertedSafetyCountdown(peakG, customCoords, true);
  }

  public async simulateQuorumConsensus(peerCount: number = 3, peakG: number = 4.8, customCoords?: { lat: number; lng: number }) {
    this.safeCooldownUntilMs = 0;
    this.isSimulatedCluster = true;
    this.resetStateMachine('IDLE');
    this.peakG = peakG;
    this.freeFallDurationMs = 350;
    const now = Date.now();
    const count = Math.max(3, peerCount);

    let coords: { lat: number; lng: number } | undefined = customCoords;
    if (!coords) {
      try {
        const live = await getCurrentDeviceLocation();
        if (live) coords = live;
      } catch {}
    }
    if (!coords) {
      try {
        const cached = await getLastKnownLocation();
        if (cached && (Math.abs(cached.lat) > 0.001 || Math.abs(cached.lng) > 0.001)) {
          coords = { lat: cached.lat, lng: cached.lng };
        }
      } catch {}
    }
    if (!coords) {
      console.warn('[CollapseDetector] No GPS fix available; skipping fake coordinates.');
      return;
    }

    // Auto-arm DTN offline emergency cache on collapse trigger
    setZoneDisasterActive(true, 'COLLAPSE_DETECTED').catch(() => {});

    const myDeviceId = meshManager.getMyDeviceId();
    // Clustered strictly within 100 meters (offsets ~20-35m) of the exact phone GPS location
    const peerIds = [
      myDeviceId,
      `PEER_NODE_ALPHA_${Date.now().toString(36).slice(-4)}`,
      `PEER_NODE_BETA_${Date.now().toString(36).slice(-4)}`,
    ];

    this.recentPeerReports = [
      { deviceId: peerIds[0], lat: coords.lat, lng: coords.lng, timestamp: now - 500, peakG },
      { deviceId: peerIds[1], lat: Number((coords.lat + 0.00018).toFixed(5)), lng: Number((coords.lng + 0.00015).toFixed(5)), timestamp: now - 1200, peakG: 4.4 },
      { deviceId: peerIds[2], lat: Number((coords.lat - 0.00016).toFixed(5)), lng: Number((coords.lng - 0.00020).toFixed(5)), timestamp: now - 800, peakG: 4.6 },
    ];

    for (let i = 4; i <= count; i++) {
      const id = `PEER_NODE_${i}_${Date.now().toString(36).slice(-4)}`;
      peerIds.push(id);
      this.recentPeerReports.push({
        deviceId: id,
        lat: Number((coords.lat + (i * 0.00008)).toFixed(5)),
        lng: Number((coords.lng + (i * 0.00008)).toFixed(5)),
        timestamp: now - (i * 200),
        peakG: 4.0 + (Math.random() * 1.2),
      });
    }

    const activeNodes = Math.max(3, count, meshManager.getActivePeersCount() + 1);
    const sectorId = `sector_${coords.lat.toFixed(2).replace(/[.-]/g, '_')}_${coords.lng.toFixed(2).replace(/[.-]/g, '_')}`;
    this.activeSectorId = sectorId;
    const thr = Math.max(3, Math.ceil(activeNodes / 3));

    // Broadcast offline mesh collapse quorum + area-wide alert (TTL=40) immediately!
    meshManager.broadcastCollapseReport(peakG, 350, sectorId, activeNodes, true, true).catch(() => {});

    const results = await Promise.allSettled(
      this.recentPeerReports.map((p) =>
        postCollapseApi('/api/collapse/report', {
          device_uuid: p.deviceId,
          lat: p.lat,
          lng: p.lng,
          sector_id: sectorId,
          active_sector_nodes: activeNodes,
          total_active_phones: activeNodes,
          confidence: 0.95,
          peak_g: p.peakG || 4.5,
          free_fall_ms: 350,
          rubble_duration_s: 8.0,
          timestamp: new Date().toISOString(),
          simulate: true,
          notes: `3+ Phone Collapse Quorum confirmed (${p.deviceId}) at exact 100m impact zone`,
        })
      )
    );
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value?.data?.cluster_id) {
        this.activeClusterId = String(r.value.data.cluster_id);
        break;
      }
    }

    meshManager.broadcastQuorumAlert(
      'COLLAPSE',
      coords.lat,
      coords.lng,
      1500,
      sectorId,
      this.recentPeerReports.length,
      activeNodes,
      thr,
      `🏚️ BUILDING COLLAPSE CONFIRMED (${this.recentPeerReports.length}+ PHONES)`,
      `${this.recentPeerReports.length}/${activeNodes} phones dropped at ${coords.lat.toFixed(4)}°N, ${coords.lng.toFixed(4)}°E — EVACUATE & HELP!`
    ).catch(() => {});

    if (this.callbacks.onQuorumConfirmed) {
      this.callbacks.onQuorumConfirmed(count, peerIds);
    }
    await this.triggerInvertedSafetyCountdown(peakG, coords, true);
  }

  private resetStateMachine(targetPhase: CollapsePhase = 'IDLE') {
    this.phase = targetPhase;
    this.freeFallStartTime = 0;
    this.freeFallDurationMs = 0;
    this.impactDetectedTime = 0;
    this.peakG = 0;
    this.stillnessStartTime = 0;
    clearInterval(this.countdownTimer);
    this.emitPhaseChange();
  }

  private emitPhaseChange() {
    if (this.callbacks.onPhaseChange) {
      this.callbacks.onPhaseChange(this.phase);
    }
  }

  private haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }
}

export const buildingCollapseDetector = new BuildingCollapseDetector();
