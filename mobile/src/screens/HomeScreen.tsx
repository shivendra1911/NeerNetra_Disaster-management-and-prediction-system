import React, { useState, useEffect, useRef } from 'react';
import { View, StyleSheet, Text, TouchableOpacity, Platform, Alert, DeviceEventEmitter, Vibration } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Activity, Radio, Map as MapIcon, ShieldAlert } from 'lucide-react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StatusScreen } from './StatusScreen';
import { MeshScreen } from './MeshScreen';
import { MapScreen } from './MapScreen';
import { GuidelinesScreen } from './GuidelinesScreen';
import { MeshStatusBadge } from '../components/MeshStatusBadge';
import { RedZoneAlertOverlay } from '../components/RedZoneAlertOverlay';
import { SafeConfirmationCountdown } from '../components/SafeConfirmationCountdown';
import { ActiveCallHUD } from '../components/ActiveCallHUD';
import { IncomingCallModal } from '../components/IncomingCallModal';
import { TopPillNav, CitizenTab } from '../components/TopPillNav';
import {
  ZonePrediction,
  LocationSyncPayload,
  MeshPeer,
  SOSType,
  NetworkMode,
} from '../types';
import {
  fetchCurrentPrediction,
  flushOfflineSOSQueue,
  sendSOSPayload,
  getNearestSafeRoute,
  getDeviceModelName,
} from '../services/api';
import {
  getLastKnownLocation,
  start5MinPeriodicLocationTracker,
  stopPeriodicLocationTracker,
  start5SecDisasterLocationStream,
  stop5SecDisasterLocationStream,
} from '../services/locationTracker';
import { getOfflineSOSQueue } from '../services/offlineStorage';
import {
  startRedZoneDangerTimer,
  stopDangerTimer,
  markUserAsSafeConfirmed,
} from '../services/dangerEscalation';
import { triggerRedZoneEmergencyAlert } from '../services/pushNotification';
import { getCurrentDeviceLocation } from '../services/locationService';
import { bleEngine, meshEngine, isMockOrFalsePeer } from '../services/bluetoothMesh';
import { mobileSirenListener, MobileSirenEvent } from '../services/mobileSirenListener';
import {
  getPendingEmergencyIntent,
  clearPendingEmergencyIntent,
  dismissIncomingCall,
  cancelAllVibrations,
  markCallAnsweredNative,
  getLocalNodeId,
  setNativeLocalLocation,
  setZoneDisasterActive,
  silenceAlertAndCooldown,
  recordLocalDtnSnapshot,
  subscribeToEmergencyWakeUp,
  getHardwareSensorStatus,
  subscribeToNativeLandslide,
  subscribeToNativeStorm,
  isIgnoringBatteryOptimizations,
  requestIgnoreBatteryOptimizations,
  openUnusedAppRestrictionsSettings,
  HardwareSensorStatus,
} from '../services/gattServerBridge';
import { startHardwareSensorStream } from '../services/hardwareSensorStream';
import { CollapseSafetyModal } from '../components/CollapseSafetyModal';
import {
  buildingCollapseDetector,
  CollapseEventData,
} from '../services/buildingCollapseDetector';
import {
  barometerStormDetector,
  StormAlert,
} from '../services/barometerStormDetector';
import { batteryPreservationManager } from '../services/batteryPreservationManager';
import {
  landslideSentinel,
  LandslideAlert,
} from '../services/landslideSentinel';

const Tab = createBottomTabNavigator();
const DEVICE_UUID_KEY = '@neernetra_device_uuid_v1';

const isUserInsideHazardZone = (userLat?: number, userLng?: number, zoneLat?: number, zoneLng?: number, maxRadiusKm = 25): boolean => {
  if (!userLat || !userLng) return false;
  if (!zoneLat || !zoneLng) return true;
  const R = 6371;
  const dLat = (zoneLat - userLat) * (Math.PI / 180);
  const dLng = (zoneLng - userLng) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(userLat * (Math.PI / 180)) * Math.cos(zoneLat * (Math.PI / 180)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c <= maxRadiusKm;
};

export const HomeScreen: React.FC = () => {
  const insets = useSafeAreaInsets();
  const [deviceUuid, setDeviceUuid] = useState<string>('local_device');
  const [prediction, setPrediction] = useState<ZonePrediction | null>(null);
  const [networkMode, setNetworkMode] = useState<NetworkMode>('ONLINE');
  const [lastLocation, setLastLocation] = useState<LocationSyncPayload | null>(null);
  const [queuedCount, setQueuedCount] = useState<number>(0);
  const [peerCount, setPeerCount] = useState<number>(0);
  const [peers, setPeers] = useState<MeshPeer[]>([]);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [showRedAlertOverlay, setShowRedAlertOverlay] = useState<boolean>(false);
  const [remainingCountdown, setRemainingCountdown] = useState<number | null>(null);
  const [sosStatus, setSosStatus] = useState<'SOS' | 'SAFE' | 'HELPING' | null>(null);
  const [forcedSiren, setForcedSiren] = useState<MobileSirenEvent | null>(null);

  // Sentinel States: Collapse, Barometer Storm, Battery, Landslide
  const [showCollapseModal, setShowCollapseModal] = useState<boolean>(false);
  const [collapseCountdown, setCollapseCountdown] = useState<number>(60);
  const [collapseEventData, setCollapseEventData] = useState<CollapseEventData | null>(null);
  const [quorumCount, setQuorumCount] = useState<number>(0);
  const [stormAlert, setStormAlert] = useState<StormAlert | null>(null);
  const [isLowPowerBeaconActive, setIsLowPowerBeaconActive] = useState<boolean>(false);
  const [landslideAlert, setLandslideAlert] = useState<LandslideAlert | null>(null);
  const [hardwareSensorStatus, setHardwareSensorStatus] = useState<HardwareSensorStatus | null>(null);

  // Active top navigation tab state
  const [currentTab, setCurrentTab] = useState<CitizenTab>('status');
  const currentTabRef = useRef<CitizenTab>('status');
  useEffect(() => {
    currentTabRef.current = currentTab;
  }, [currentTab]);
  const meshInitPromiseRef = useRef<Promise<any> | null>(null);
  const meshSubsRef = useRef<Array<() => void>>([]);
  const silencedQuorumUntilRef = useRef<Map<string, number>>(new Map());
  const armedByDangerEffectRef = useRef<boolean>(false);
  const [targetHavenCoords, setTargetHavenCoords] = useState<{ lat: number; lng: number } | null>(null);

  // BLE Intercom / Calling States
  const [activeCallPeer, setActiveCallPeer] = useState<{
    id: string;
    name: string;
    distance?: number;
    hopCount?: number;
    isGroupCall?: boolean;
    status?: 'CALLING' | 'CONNECTED';
  } | null>(null);
  const [incomingCaller, setIncomingCaller] = useState<{
    id: string;
    name: string;
    distance?: number;
    hopCount?: number;
    isGroupCall?: boolean;
  } | null>(null);

  const isUserInDangerZone = Boolean(
    prediction?.alert_color === 'RED' &&
    (prediction?.flood_probability_percent ?? 0) > 60 &&
    (prediction.zone_id === 'live_user_location' ||
      isUserInsideHazardZone(lastLocation?.lat, lastLocation?.lng, 30.5573, 79.5642, 25))
  );

  const isRedZone =
    Boolean(forcedSiren?.active) ||
    isUserInDangerZone ||
    sosStatus === 'SOS';

  // Feed Lock 1 (Zone Disaster) into native DTN cache gate without clobbering manual DTN tests!
  useEffect(() => {
    if (forcedSiren?.active) {
      armedByDangerEffectRef.current = true;
      setZoneDisasterActive(true, 'ACTIVE_SIREN').catch(() => {});
    } else if (isUserInDangerZone) {
      armedByDangerEffectRef.current = true;
      setZoneDisasterActive(true, 'RED_FLOOD_PREDICTION').catch(() => {});
    } else if (armedByDangerEffectRef.current) {
      armedByDangerEffectRef.current = false;
      setZoneDisasterActive(false, '').catch(() => {});
    }
  }, [forcedSiren?.active, isUserInDangerZone]);

  useEffect(() => {
    initDeviceUuid();
    loadPrediction();
    checkOfflineQueue();

    // Start background listener for Forced Civil Defense Sirens from web admin
    mobileSirenListener.start((event) => {
      if (event.active) {
        setForcedSiren(event);
        setShowRedAlertOverlay(true);
        setSosStatus('SOS');
        startRedZoneDangerTimer(
          deviceUuid,
          300,
          (remSeconds) => setRemainingCountdown(remSeconds),
          () => {
            setRemainingCountdown(0);
            checkOfflineQueue();
          },
          () => {
            console.log('[HomeScreen] Auto-confirming SAFE via Touch-Free Gyro/Motion Sensor!');
            handleConfirmSafe(true);
          },
          true // force start countdown!
        );
      } else {
        setForcedSiren(null);
        setShowRedAlertOverlay(false);
      }
    });

    // Emergency Wake-Up listener (Handles incoming calls & SOS alerts when phone is woken up or locked)
    const handleWakeIntent = async (data: any) => {
      if (!data) return;
      console.log('[HomeScreen] 🚨 Processed emergency wake-up intent from lock screen:', data);
      if (data.emergency_type === 'CALL_REQ' || data.emergency_type === 'GROUP_CALL' || data.caller_name) {
        if (data.auto_answer) {
          console.log('[HomeScreen] 📞 Auto-answering call accepted via WhatsApp-style incoming call screen!');
          const caller = {
            id: data.caller_id || 'remote_node',
            name: data.caller_name || 'Emergency Node',
            hopCount: 1,
            isGroupCall: Boolean(data.is_group_call || data.emergency_type === 'GROUP_CALL'),
            status: 'CONNECTED' as const,
          };
          // Show ActiveCallHUD (PTT + Hangup) IMMEDIATELY in 0ms before waiting on mesh init!
          setActiveCallPeer(caller);
          setIncomingCaller(null);
          markCallAnsweredNative().catch(() => {});
          // Ensure bleEngine.init() has loaded native persistent nodeId BEFORE sending CALL_ACCEPT!
          if (meshInitPromiseRef.current) {
            try { await meshInitPromiseRef.current; } catch {}
          }
          (meshEngine as any).acceptCall(data.caller_id || 'remote_node');
        } else {
          setIncomingCaller({
            id: data.caller_id || 'remote_node',
            name: data.caller_name || 'Emergency Node',
            hopCount: 1,
            isGroupCall: Boolean(data.is_group_call || data.emergency_type === 'GROUP_CALL'),
          });
        }
      }
      clearPendingEmergencyIntent();
    };

    getPendingEmergencyIntent().then(handleWakeIntent);
    const unsubscribeWake = subscribeToEmergencyWakeUp(handleWakeIntent);

    // 1. Building Collapse 3-Phase Kinetic Sentinel
    buildingCollapseDetector.startMonitoring({
      onCollapseTriggered: (data) => {
        setCollapseEventData(data);
        setShowCollapseModal(true);
        setCollapseCountdown(60);
      },
      onCountdownTick: (secs) => {
        setCollapseCountdown(secs);
      },
      onAlarmCancelled: () => {
        setShowCollapseModal(false);
      },
      onEmergencyDispatched: () => {
        setShowCollapseModal(false);
        setSosStatus('SOS');
      },
      onQuorumConfirmed: (count) => {
        setQuorumCount(count);
      },
    });

    // 2. In-Device Barometric Pressure Storm Sentinel
    barometerStormDetector.startMonitoring({
      onStormAlert: (alert) => {
        setStormAlert(alert);
      },
    });

    // 3. Zero-Minute Battery Auto-Preservation Protocol
    batteryPreservationManager.startMonitoring({
      onLowPowerModeChanged: (isLow) => {
        setIsLowPowerBeaconActive(isLow);
      },
    });

    // 4. Wayanad Night-Mode Landslide Harmonic Tremor Sentinel
    landslideSentinel.startMonitoring({
      onLandslideTriggered: (alert) => {
        setLandslideAlert(alert);
      },
      onAlertCancelled: () => {
        setLandslideAlert(null);
      },
    });

    // 5. Live 50Hz Physical Bosch MEMS Hardware Telemetry Stream (Active Real-Time Fluctuations)
    const unsubHardwareSensorStream = startHardwareSensorStream((status) => {
      setHardwareSensorStatus(status);
    });

    // 6. Direct subscriptions to native Android background landslide & storm events
    const unsubNativeLandslide = subscribeToNativeLandslide(({ tremorG, durationMs }) => {
      // Dispatches telemetry to 1/3rd quorum consensus pipeline without sounding local alarm
      console.log(`[HomeScreen] Native background tremor telemetry: ${tremorG}g for ${durationMs}ms`);
    });

    const unsubNativeStorm = subscribeToNativeStorm(({ dropHpa, currentHpa }) => {
      const isCritical = dropHpa >= 6.0;
      setStormAlert({
        severity: isCritical ? 'CLOUDBURST_CRITICAL' : 'SQUALL_WARNING',
        pressureDeltaHpa: dropHpa,
        currentPressureHpa: currentHpa,
        baselinePressureHpa: currentHpa + dropHpa,
        timeWindowHours: 3,
        title: isCritical ? '⛈️ RAPID CYCLONIC PRESSURE COLLAPSE' : '⚠️ SEVERE SQUALL / MONSOON DROP DETECTED',
        message: isCritical
          ? `Atmospheric pressure dropped by ${dropHpa.toFixed(1)} hPa in <=3h! Extreme cloudburst imminent.`
          : `Atmospheric pressure dropped by ${dropHpa.toFixed(1)} hPa in <=3h. Severe convective thunderstorm approaching.`,
        timestamp: Date.now(),
      });
    });

    // 7. Listen for native/mesh area-wide QUORUM_ALERT (respecting user SAFE/dismiss cooldown!)
    const subQuorumAlert = DeviceEventEmitter.addListener('NEERNETRA_QUORUM_ALERT', (ev: any) => {
      if (!ev) return;
      const alertType = String(ev.alertType || 'LANDSLIDE').toUpperCase();
      const qKey = `${alertType}_${ev.sectorId || ''}`;
      const typeKey = `TYPE_${alertType}`;
      const now = Date.now();
      if (
        (silencedQuorumUntilRef.current.get(qKey) || 0) > now ||
        (silencedQuorumUntilRef.current.get(typeKey) || 0) > now
      ) {
        return;
      }
      setForcedSiren({
        active: true,
        zoneName: ev.sectorId || 'Affected Sector',
        message: ev.message || `${alertType} CONFIRMED BY SECTOR CONSENSUS — EVACUATE NOW!`,
        authorizedBy: 'NeerNetra 1/3rd Quorum Consensus',
        dispatchedAt: `quorum_${qKey}_${Math.floor(now / 60000)}`,
      } as any);
      setShowRedAlertOverlay(true);
      setSosStatus('SOS');
      if (alertType === 'LANDSLIDE') {
        setLandslideAlert({
          title: ev.title || '⛰️ LANDSLIDE CONFIRMED BY 1/3RD SECTOR CONSENSUS',
          message: ev.message || 'Evacuate to high ground immediately!',
          tremorFrequencyHz: 18.5,
          durationSeconds: 30,
          timestamp: now,
          location: { lat: Number(ev.lat || 0), lng: Number(ev.lng || 0) },
        });
      } else if (ev.affectedCount) {
        setQuorumCount(Number(ev.affectedCount));
      }
    });

    return () => {
      subQuorumAlert.remove();
      meshSubsRef.current.forEach((fn) => { try { fn(); } catch {} });
      meshSubsRef.current = [];
      unsubHardwareSensorStream();
      unsubNativeLandslide();
      unsubNativeStorm();
      mobileSirenListener.stop();
      unsubscribeWake();
      stopPeriodicLocationTracker();
      stop5SecDisasterLocationStream();
      buildingCollapseDetector.stopMonitoring();
      barometerStormDetector.stopMonitoring();
      batteryPreservationManager.stopMonitoring();
      landslideSentinel.stopMonitoring();
    };
  }, []);

  const initDeviceUuid = async () => {
    try {
      // ALWAYS resolve native Android persistent local_node_id FIRST so web telemetry,
      // BLE mesh, DTN cache, and quorum counts share ONE canonical device identity!
      let storedUuid = '';
      if (Platform.OS === 'android') {
        try {
          storedUuid = (await getLocalNodeId()) || '';
        } catch {}
      }
      if (!storedUuid) {
        storedUuid = (await AsyncStorage.getItem(DEVICE_UUID_KEY)) || '';
      }
      if (!storedUuid) {
        storedUuid = 'dev_' + Math.random().toString(16).substring(2, 12);
      }
      await AsyncStorage.setItem(DEVICE_UUID_KEY, storedUuid);
      setDeviceUuid(storedUuid);
      const cachedLoc = await getLastKnownLocation();
      setLastLocation(cachedLoc);

      // Clean up any previous mesh/emitter subscriptions before registering fresh ones
      meshSubsRef.current.forEach((fn) => { try { fn(); } catch {} });
      meshSubsRef.current = [];

      // Sync persistent native GPS location
      if (cachedLoc?.lat && cachedLoc?.lng) {
        setNativeLocalLocation(cachedLoc.lat, cachedLoc.lng).catch(() => {});
      }

      // Multi-listener peer updates (no single-slot callback clobbering!)
      const unsubPeers = meshEngine.subscribePeers((newPeers: MeshPeer[]) => {
        const genuine = newPeers.filter((p) => !isMockOrFalsePeer(p.id, p.name));
        setPeers(genuine);
        setPeerCount(genuine.length);
      });
      meshSubsRef.current.push(unsubPeers);

      (meshEngine as any).onSOSRelayed = async () => {
        checkOfflineQueue();
      };

      // Lazy-init Bluetooth on native Android/iOS BEFORE starting location trackers
      let canonicalUuid = storedUuid;
      if (Platform.OS !== 'web') {
        const modelName = getDeviceModelName();
        const nodeName = `Citizen [${modelName || storedUuid.substring(0, 8)}]`;
        const initP = bleEngine.init(storedUuid, nodeName);
        meshInitPromiseRef.current = initP;
        await initP;
        const resolvedId = bleEngine.getMyDeviceId();
        if (resolvedId && resolvedId !== canonicalUuid) {
          canonicalUuid = resolvedId;
          await AsyncStorage.setItem(DEVICE_UUID_KEY, resolvedId);
          setDeviceUuid(resolvedId);
        }
        const initialPeers = meshEngine.getConnectedPeers();
        setPeers([...initialPeers]);
        setPeerCount(initialPeers.length);

        const s1 = DeviceEventEmitter.addListener('NEERNETRA_INCOMING_CALL', (data: any) => {
          setIncomingCaller({
            id: data.callerId,
            name: data.callerName,
            distance: data.distance || 50,
            hopCount: data.hopCount || 1,
            isGroupCall: Boolean(data.isGroupCall),
          });
        });
        const s2 = DeviceEventEmitter.addListener('NEERNETRA_OUTGOING_CALL', (call: any) => {
          setActiveCallPeer({
            id: call.id,
            name: call.name,
            distance: call.distance || 50,
            hopCount: call.hopCount || 1,
            isGroupCall: Boolean(call.isGroupCall),
            status: 'CALLING',
          });
        });
        const s3 = DeviceEventEmitter.addListener('NEERNETRA_CALL_ANSWERED', (data: any) => {
          setActiveCallPeer((prev) => ({
            id: data?.peerId || prev?.id || 'peer',
            name: data?.responderName || prev?.name || 'Citizen Node',
            distance: prev?.distance || 50,
            hopCount: prev?.hopCount || 1,
            isGroupCall: prev?.isGroupCall || false,
            status: 'CONNECTED',
          }));
        });
        const s4 = DeviceEventEmitter.addListener('NEERNETRA_CALL_ENDED', (data: any) => {
          try { Vibration.cancel(); } catch {}
          cancelAllVibrations().catch(() => {});
          dismissIncomingCall().catch(() => {});
          setActiveCallPeer(null);
          setIncomingCaller(null);
          if (data?.reason === 'declined') {
            Alert.alert('Call Declined', 'The peer declined or is unavailable.');
          }
        });
        const unsubMsg = (meshEngine as any).subscribeMessages((msg: any) => {
          if (currentTabRef.current !== 'mesh') {
            Alert.alert(`💬 ${msg.senderName}`, msg.text, [
              { text: 'Open Chat', onPress: () => setCurrentTab('mesh') },
              { text: 'Dismiss', style: 'cancel' },
            ]);
          }
        });
        meshSubsRef.current.push(() => s1.remove(), () => s2.remove(), () => s3.remove(), () => s4.remove(), unsubMsg);

        (meshEngine as any).onStateChange = (state: string) => {
          if (state === 'PoweredOff') setNetworkMode('OFFLINE_QUEUED');
        };
      }
    } catch (e) {
      console.warn('[HomeScreen] Device UUID / BLE init failed:', e);
    }
  };

  const loadPrediction = async () => {
    try {
      const loc = await getLastKnownLocation();
      const data = await fetchCurrentPrediction('local_sector', loc?.lat, loc?.lng);
      setPrediction(data);
      setNetworkMode('ONLINE');

      const insideDangerZone =
        data.alert_color === 'RED' &&
        data.flood_probability_percent > 60 &&
        (data.zone_id === 'live_user_location' ||
          isUserInsideHazardZone(loc?.lat, loc?.lng, 30.5573, 79.5642, 25));

      if (insideDangerZone) {
        setZoneDisasterActive(true, 'RED_ZONE_FLOOD').catch(() => {});
        triggerRedZoneEmergencyAlert(data.zone_id, data.flood_probability_percent, data.primary_trigger);
        setShowRedAlertOverlay(true);

        startRedZoneDangerTimer(
          deviceUuid,
          300,
          (remSeconds) => setRemainingCountdown(remSeconds),
          () => {
            setRemainingCountdown(0);
            checkOfflineQueue();
          },
          () => {
            console.log('[HomeScreen] Auto-confirming SAFE via Touch-Free Gyro/Motion Sensor!');
            handleConfirmSafe(true);
          }
        );
      }
    } catch (e) {
      setNetworkMode('BLE_MESH');
    }
  };

  const checkOfflineQueue = async () => {
    const queue = await getOfflineSOSQueue();
    setQueuedCount(queue.length);
    setPeerCount(meshEngine.getConnectedPeers().length);
    setLastLocation(await getLastKnownLocation());
  };

  const disarmAllAlertsLocally = (reason: 'SAFE' | 'COLLAPSE' | 'LANDSLIDE' | 'DISMISS' = 'SAFE') => {
    const until = Date.now() + 10 * 60_000;
    if (reason === 'COLLAPSE' || reason === 'SAFE' || reason === 'DISMISS') {
      silencedQuorumUntilRef.current.set('TYPE_COLLAPSE', until);
    }
    if (reason === 'LANDSLIDE' || reason === 'SAFE' || reason === 'DISMISS') {
      silencedQuorumUntilRef.current.set('TYPE_LANDSLIDE', until);
    }
    if (forcedSiren?.zoneName) {
      silencedQuorumUntilRef.current.set(`COLLAPSE_${forcedSiren.zoneName}`, until);
      silencedQuorumUntilRef.current.set(`LANDSLIDE_${forcedSiren.zoneName}`, until);
    }
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    stopDangerTimer();
    stop5SecDisasterLocationStream();
    setRemainingCountdown(null);
    setForcedSiren(null);
    setShowRedAlertOverlay(false);
    setShowCollapseModal(false);
    setLandslideAlert(null);
    setQuorumCount(0);
    if (forcedSiren?.dispatchedAt) {
      mobileSirenListener.markSirenSilenced(forcedSiren.dispatchedAt, forcedSiren.zoneName ? `zone_${forcedSiren.zoneName}` : undefined);
    } else {
      mobileSirenListener.silenceAlarm(true);
    }
    if (reason === 'COLLAPSE' || reason === 'SAFE' || reason === 'DISMISS') {
      mobileSirenListener.silenceEntityType('COLLAPSE');
      silenceAlertAndCooldown('COLLAPSE', forcedSiren?.zoneName || '', 10).catch(() => {});
    }
    if (reason === 'LANDSLIDE' || reason === 'SAFE' || reason === 'DISMISS') {
      mobileSirenListener.silenceEntityType('LANDSLIDE');
      silenceAlertAndCooldown('LANDSLIDE', forcedSiren?.zoneName || '', 10).catch(() => {});
    }
    if (armedByDangerEffectRef.current) {
      armedByDangerEffectRef.current = false;
      setZoneDisasterActive(false, '').catch(() => {});
    }
  };

  const handleConfirmSafe = async (isTouchFree: boolean = false) => {
    await markUserAsSafeConfirmed(deviceUuid);
    disarmAllAlertsLocally('SAFE');
    setSosStatus('SAFE');
    // Also cancel any active collapse/landslide detector state cleanly
    buildingCollapseDetector.confirmUserSafe(true).catch(() => {});
    landslideSentinel.cancelAlert();
    let lat = lastLocation?.lat;
    let lng = lastLocation?.lng;
    try {
      const liveGps = await getCurrentDeviceLocation();
      if (liveGps && liveGps.lat && liveGps.lng) {
        lat = liveGps.lat;
        lng = liveGps.lng;
      }
    } catch {}

    if (!lat || !lng) {
      Alert.alert('Location Needed', 'Waiting for a GPS fix before sending your location.');
      return;
    }

    await sendSOSPayload({
      device_uuid: deviceUuid,
      lat,
      lng,
      status: 'SAFE',
      sos_type: isTouchFree ? 'TOUCH_FREE_MOTION_SAFE' : 'CHECKIN',
      notes: isTouchFree
        ? 'Confirmed SAFE via Internal Gyro/Motion Sensor (Touch-Free / Damaged Screen Lift Gesture)'
        : 'Confirmed SAFE by citizen tap',
      is_mesh_relayed: networkMode === 'BLE_MESH',
      timestamp: new Date().toISOString(),
    });
  };

  const handleSOSTrigger = async (type: SOSType) => {
    setSosStatus('SOS');
    let lat = lastLocation?.lat;
    let lng = lastLocation?.lng;
    try {
      const liveGps = await getCurrentDeviceLocation();
      if (liveGps && liveGps.lat && liveGps.lng) {
        lat = liveGps.lat;
        lng = liveGps.lng;
      }
    } catch {}

    const payload = {
      device_uuid: deviceUuid,
      lat: lat || 0,
      lng: lng || 0,
      status: 'SOS' as const,
      sos_type: type,
      notes: `Immediate assistance required: ${type}`,
      is_mesh_relayed: networkMode === 'BLE_MESH',
      timestamp: new Date().toISOString(),
    };

    // Auto-arm offline cache & broadcast over BLE mesh immediately
    setZoneDisasterActive(true, `LOCAL_SOS_${type}`).catch(() => {});
    if (networkMode === 'BLE_MESH') {
      (meshEngine as any).broadcastSOS(payload);
    }
    recordLocalDtnSnapshot(true, type, payload.lat, payload.lng, 20).catch(() => {});
    if (payload.lat && payload.lng) {
      await sendSOSPayload(payload);
    }
    start5SecDisasterLocationStream(deviceUuid);
    await checkOfflineQueue();
  };

  const handleAcceptIncomingCall = async () => {
    if (!incomingCaller) return;
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    markCallAnsweredNative().catch(() => {});
    await (meshEngine as any).acceptCall(incomingCaller.id);
    setActiveCallPeer({ ...incomingCaller, status: 'CONNECTED' });
    setIncomingCaller(null);
  };

  const handleDeclineIncomingCall = () => {
    if (!incomingCaller) return;
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    dismissIncomingCall().catch(() => {});
    const callerId = incomingCaller.id;
    setIncomingCaller(null);
    (meshEngine as any).declineCall(callerId).catch(() => {});
  };

  const handleEndActiveCall = () => {
    try { Vibration.cancel(); } catch {}
    cancelAllVibrations().catch(() => {});
    dismissIncomingCall().catch(() => {});
    if (activeCallPeer) {
      const peerId = activeCallPeer.id;
      setActiveCallPeer(null);
      (meshEngine as any).endCall(peerId).catch(() => {});
    }
  };

  const handleSimulateCollapse = async () => {
    let loc = lastLocation ? { lat: lastLocation.lat, lng: lastLocation.lng } : null;
    if (!loc) {
      try {
        loc = await getCurrentDeviceLocation();
      } catch {}
    }
    if (!loc) {
      Alert.alert('Location Needed', 'Enable GPS and wait for a fix so the collapse alert plots at your real location.');
      return;
    }

    setQuorumCount(0);
    setCollapseCountdown(60);
    setCollapseEventData({
      confidence: 0.98,
      peakG: 4.8,
      rubbleDurationMs: 8000,
      freeFallDurationMs: 350,
      timestamp: Date.now(),
      location: loc,
    });
    setShowCollapseModal(true);
    await buildingCollapseDetector.simulateCollapseEvent(4.8, loc);
  };

  const handleSimulateQuorumCollapse = async () => {
    let loc = lastLocation ? { lat: lastLocation.lat, lng: lastLocation.lng } : null;
    if (!loc) {
      try {
        loc = await getCurrentDeviceLocation();
      } catch {}
    }
    if (!loc) {
      Alert.alert('Location Needed', 'Enable GPS and wait for a fix so the collapse quorum plots at your real location.');
      return;
    }

    setQuorumCount(3);
    setCollapseCountdown(60);
    setCollapseEventData({
      confidence: 0.98,
      peakG: 4.8,
      rubbleDurationMs: 8000,
      freeFallDurationMs: 350,
      timestamp: Date.now(),
      location: loc,
    });
    setShowCollapseModal(true);
    await buildingCollapseDetector.simulateQuorumConsensus(3, 4.8, loc);
  };

  const handleSimulateLandslide = async () => {
    let loc = lastLocation ? { lat: lastLocation.lat, lng: lastLocation.lng } : null;
    if (!loc) {
      try {
        loc = await getCurrentDeviceLocation();
      } catch {}
    }
    if (!loc) {
      Alert.alert('Location Needed', 'Enable GPS and wait for a fix so the landslide alert plots at your real location.');
      return;
    }
    landslideSentinel.simulateLandslideTremor(loc);
  };

  const handleSimulateStormDrop = () => {
    barometerStormDetector.simulatePressureDrop(4.5);
  };

  const handleToggleLowPowerBeacon = () => {
    if (isLowPowerBeaconActive) {
      batteryPreservationManager.simulateBatteryRestored();
    } else {
      batteryPreservationManager.simulateCriticalBattery(12);
    }
  };

  return (
    <View style={styles.container}>
      {/* Top Header with App Logo, Phone Model, Network Status, and Tab Switcher */}
      <TopPillNav
        activeTab={currentTab}
        onTabChange={(tab) => setCurrentTab(tab)}
        networkMode={networkMode}
        topInset={insets.top}
        phoneModel={getDeviceModelName()}
      />

      {/* Acoustic Forced Siren Banner */}
      {forcedSiren?.active && (
        <View style={styles.forcedSirenBanner}>
          <Text style={styles.forcedSirenTitle}>
            🚨 EMERGENCY CIVIL DEFENSE ALARM ACTIVATED
          </Text>
          <Text style={styles.forcedSirenSubtitle}>
            {forcedSiren.message || 'Immediate high-ground evacuation ordered by NDRF / SDMA! Move to safe haven now.'}
          </Text>
          <TouchableOpacity
            style={styles.silenceBtn}
            activeOpacity={0.8}
            onPress={() => {
              handleConfirmSafe(false);
            }}
          >
            <Text style={styles.silenceBtnText}>SILENCE ALARM & CONFIRM SAFE</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* In-Device Barometric Pressure Storm Sentinel Alert Banner */}
      {stormAlert && (
        <View style={styles.stormBanner}>
          <Text style={styles.stormTitle}>{stormAlert.title}</Text>
          <Text style={styles.stormSubtitle}>{stormAlert.message}</Text>
          <TouchableOpacity
            style={styles.stormDismissBtn}
            activeOpacity={0.8}
            onPress={() => setStormAlert(null)}
          >
            <Text style={styles.stormDismissText}>ACKNOWLEDGE STORM ALERT</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Wayanad Night Landslide Harmonic Tremor Alert Banner */}
      {landslideAlert && (
        <View style={styles.landslideBanner}>
          <Text style={styles.landslideTitle}>{landslideAlert.title}</Text>
          <Text style={styles.landslideSubtitle}>{landslideAlert.message}</Text>
          <View style={styles.landslideBtnRow}>
            <TouchableOpacity
              style={styles.landslideEvacBtn}
              activeOpacity={0.8}
              onPress={() => {
                setCurrentTab('map');
                setLandslideAlert(null);
              }}
            >
              <Text style={styles.landslideBtnText}>EVACUATE TO HIGH GROUND</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.landslideSafeBtn}
              activeOpacity={0.8}
              onPress={() => {
                disarmAllAlertsLocally('LANDSLIDE');
                landslideSentinel.cancelAlert();
              }}
            >
              <Text style={styles.landslideSafeBtnText}>SILENCE & CANCEL</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Zero-Minute Battery Auto-Preservation USAR Beacon Mode */}
      {isLowPowerBeaconActive && (
        <View style={styles.lowPowerBanner}>
          <Text style={styles.lowPowerText}>
            🪫 100+ HOUR LOW-POWER USAR BLE BEACON ACTIVE (&le;15% BATTERY)
          </Text>
        </View>
      )}

      {/* Connectivity badge only when in mesh/offline mode or unsynced queue exists */}
      {(networkMode !== 'ONLINE' || queuedCount > 0) && (
        <MeshStatusBadge
          mode={networkMode}
          peerCount={peerCount}
          queuedCount={queuedCount}
          onSyncPress={async () => {
            setSyncing(true);
            await flushOfflineSOSQueue();
            await checkOfflineQueue();
            setSyncing(false);
          }}
          syncing={syncing}
        />
      )}

      {activeCallPeer && (
        <View style={{ zIndex: 1000, elevation: 12 }}>
          <ActiveCallHUD
            peer={activeCallPeer}
            onEndCall={handleEndActiveCall}
          />
        </View>
      )}

      <IncomingCallModal
        visible={Boolean(incomingCaller)}
        caller={incomingCaller}
        onAccept={handleAcceptIncomingCall}
        onDecline={handleDeclineIncomingCall}
      />

      {remainingCountdown !== null && remainingCountdown > 0 && (
        <SafeConfirmationCountdown
          remainingSeconds={remainingCountdown}
          onConfirmSafe={handleConfirmSafe}
        />
      )}

      {/* Screen Container without Bottom Navigation Bar */}
      <View style={styles.screenBody}>
        {currentTab === 'status' && (
          <StatusScreen
            prediction={prediction}
            lastLocation={lastLocation}
            isRedZone={isRedZone}
            onSOSTrigger={handleSOSTrigger}
            networkMode={networkMode}
            onRefresh={loadPrediction}
            onNavigate={(tab, coords) => {
              if (coords) setTargetHavenCoords(coords);
              setCurrentTab(tab);
            }}
            onConfirmSafe={() => handleConfirmSafe(false)}
            onSimulateCollapse={handleSimulateCollapse}
            onSimulateQuorumCollapse={handleSimulateQuorumCollapse}
            onSimulateLandslide={handleSimulateLandslide}
            onSimulateStormDrop={handleSimulateStormDrop}
            onToggleLowPowerBeacon={handleToggleLowPowerBeacon}
            isLowPowerBeaconActive={isLowPowerBeaconActive}
            quorumCount={quorumCount}
            stormAlertActive={Boolean(stormAlert)}
            landslideAlertActive={Boolean(landslideAlert)}
            hardwareSensorStatus={hardwareSensorStatus}
          />
        )}

        {currentTab === 'map' && (
          <MapScreen
            lastLocation={lastLocation}
            peers={peers}
            isRedZone={isRedZone}
            networkMode={networkMode}
            targetHavenCoords={targetHavenCoords}
            onBack={() => setCurrentTab('status')}
          />
        )}

        {currentTab === 'mesh' && (
          <MeshScreen
            peers={peers}
            networkMode={networkMode}
            onInitiateCall={(peer: any) => {
              setActiveCallPeer({ ...peer, status: 'CALLING' });
              (meshEngine as any).initiateCall(peer.id, peer.name).catch(() => {});
            }}
            onInitiateGroupCall={() => {
              setActiveCallPeer({
                id: 'GROUP_CALL',
                name: '🚨 ALL EMERGENCY NODES (GROUP CALL)',
                hopCount: 1,
                isGroupCall: true,
                status: 'CALLING',
              });
              (meshEngine as any).initiateGroupCall().catch(() => {});
            }}
            onBack={() => setCurrentTab('status')}
          />
        )}

        {currentTab === 'directives' && (
          <GuidelinesScreen
            onBack={() => setCurrentTab('status')}
          />
        )}
      </View>

      <RedZoneAlertOverlay
        visible={showRedAlertOverlay}
        zoneName={forcedSiren?.zoneName || prediction?.zone_name || 'Civil Emergency Hazard Zone'}
        floodProbability={forcedSiren ? 88.5 : prediction?.flood_probability_percent || 80.0}
        triggerReason={forcedSiren?.message || prediction?.primary_trigger || 'Civil Defense Emergency Siren Dispatched by NDRF / SDMA'}
        onTriggerSOS={() => {
          handleSOSTrigger('TRAPPED');
          setShowRedAlertOverlay(false);
        }}
        onConfirmSafe={() => {
          handleConfirmSafe(false);
        }}
        onDismiss={() => {
          disarmAllAlertsLocally('DISMISS');
        }}
      />

      {/* 3-Phase Kinetic Structural Collapse Safety Confirmation Modal */}
      <CollapseSafetyModal
        visible={showCollapseModal}
        secondsRemaining={collapseCountdown}
        eventData={collapseEventData}
        quorumCount={quorumCount}
        onConfirmSafe={() => {
          disarmAllAlertsLocally('COLLAPSE');
          setSosStatus('SAFE');
          buildingCollapseDetector.confirmUserSafe(true).catch(() => {});
        }}
        onDispatchImmediately={() => buildingCollapseDetector.autoDispatchRescue()}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F8F9F5',
  },
  screenBody: {
    flex: 1,
  },
  forcedSirenBanner: {
    backgroundColor: '#dc2626',
    paddingHorizontal: 16,
    paddingVertical: 12,
    alignItems: 'center',
    borderBottomWidth: 2,
    borderBottomColor: '#fca5a5',
  },
  forcedSirenTitle: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.5,
    textAlign: 'center',
    textTransform: 'uppercase',
  },
  forcedSirenSubtitle: {
    color: '#fee2e2',
    fontSize: 11,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 3,
    lineHeight: 15,
  },
  silenceBtn: {
    marginTop: 8,
    backgroundColor: '#ffffff',
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 20,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    elevation: 3,
  },
  silenceBtnText: {
    color: '#dc2626',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  stormBanner: {
    backgroundColor: '#0F172A',
    borderBottomWidth: 2,
    borderBottomColor: '#38BDF8',
    paddingHorizontal: 16,
    paddingVertical: 12,
    alignItems: 'center',
  },
  stormTitle: {
    color: '#38BDF8',
    fontSize: 13,
    fontWeight: '900',
    textAlign: 'center',
    letterSpacing: 0.4,
  },
  stormSubtitle: {
    color: '#E2E8F0',
    fontSize: 11,
    fontWeight: '500',
    textAlign: 'center',
    marginTop: 3,
    lineHeight: 15,
  },
  stormDismissBtn: {
    marginTop: 8,
    backgroundColor: '#0284C7',
    paddingHorizontal: 14,
    paddingVertical: 5,
    borderRadius: 14,
  },
  stormDismissText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  lowPowerBanner: {
    backgroundColor: '#78350F',
    borderBottomWidth: 1,
    borderBottomColor: '#F59E0B',
    paddingHorizontal: 12,
    paddingVertical: 6,
    alignItems: 'center',
  },
  lowPowerText: {
    color: '#FEF3C7',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.3,
    textAlign: 'center',
  },
  landslideBanner: {
    backgroundColor: '#78350F',
    borderBottomWidth: 2,
    borderBottomColor: '#F59E0B',
    paddingHorizontal: 16,
    paddingVertical: 12,
    alignItems: 'center',
  },
  landslideTitle: {
    color: '#FDE68A',
    fontSize: 13,
    fontWeight: '900',
    textAlign: 'center',
    letterSpacing: 0.4,
  },
  landslideSubtitle: {
    color: '#FEF3C7',
    fontSize: 11,
    fontWeight: '500',
    textAlign: 'center',
    marginTop: 3,
    lineHeight: 15,
  },
  landslideBtnRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 8,
  },
  landslideEvacBtn: {
    backgroundColor: '#DC2626',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
  },
  landslideSafeBtn: {
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
  },
  landslideBtnText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  landslideSafeBtnText: {
    color: '#78350F',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
});
