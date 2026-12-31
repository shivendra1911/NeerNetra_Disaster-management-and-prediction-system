import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  Text,
  Alert,
  Modal,
  TouchableWithoutFeedback,
  Vibration,
} from 'react-native';
import * as Speech from 'expo-speech';
import Svg, { Path } from 'react-native-svg';
import {
  AlertTriangle,
  ShieldCheck,
  HeartPulse,
  Navigation,
  ArrowRight,
  Utensils,
  Droplets,
  Mountain,
  Radio,
  ShieldAlert,
  Map as MapIcon,
  X,
  CheckCircle2,
} from 'lucide-react-native';
import { NearbyVictimsHelpCard } from '../components/NearbyVictimsHelpCard';
import { ZonePrediction, SOSType } from '../types';
import { updateSafetyStatus } from '../services/api';
import { HardwareSensorStatus, SilentLedgerStatus } from '../services/gattServerBridge';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';

interface StatusScreenProps {
  prediction: ZonePrediction | null;
  lastLocation?: { lat: number; lng: number } | null;
  isRedZone?: boolean;
  onSOSTrigger?: (type: any) => void;
  networkMode?: string;
  onRefresh?: () => void;
  onNavigate?: (tab: 'map' | 'mesh' | 'directives' | 'missing', targetCoords?: { lat: number; lng: number }) => void;
  onCallPeer?: (peer: any) => void;
  onConfirmSafe?: () => void;
  isLowPowerBeaconActive?: boolean;
  quorumCount?: number;
  stormAlertActive?: boolean;
  landslideAlertActive?: boolean;
  hardwareSensorStatus?: HardwareSensorStatus | null;
  silentLedgerStatus?: SilentLedgerStatus | null;
  peerCount?: number;
}

export const StatusScreen: React.FC<StatusScreenProps> = ({
  prediction,
  lastLocation,
  isRedZone = false,
  onSOSTrigger,
  networkMode = 'ONLINE',
  onRefresh,
  onNavigate,
  onCallPeer,
  onConfirmSafe,
  isLowPowerBeaconActive = false,
  quorumCount = 0,
  stormAlertActive = false,
  landslideAlertActive = false,
  hardwareSensorStatus,
  silentLedgerStatus,
  peerCount = 0,
}) => {
  const [safetyStatus, setSafetyStatus] = useState<'UNKNOWN' | 'SAFE' | 'DANGER'>('UNKNOWN');
  const [activeDistress, setActiveDistress] = useState<SOSType | null>(null);
  const [showSOSModal, setShowSOSModal] = useState<boolean>(false);
  const [verifiedTimestamp, setVerifiedTimestamp] = useState<string | null>(null);
  const timerRef = useRef<any>(null);

  const deviceId = Constants.installationId || 'dev_unknown';

  const prob = prediction ? prediction.flood_probability_percent : 0;
  const alertColor = prediction ? prediction.alert_color : 'SAFE';
  const zoneName = prediction?.zone_name || 'Awaiting a current local report';

  const markAsSafe = async () => {
    setSafetyStatus('SAFE');
    setActiveDistress(null);
    setShowSOSModal(false);
    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setVerifiedTimestamp(nowTime);

    if (timerRef.current) clearTimeout(timerRef.current);

    try {
      Vibration.vibrate([0, 80, 50, 80]);
      Speech.speak('You marked yourself safe.');
    } catch {}

    if (onConfirmSafe) {
      onConfirmSafe();
    }

    const logged=await updateSafetyStatus(deviceId,'SAFE');
    Alert.alert('Marked safe',logged?'Server acknowledged the update.':'Saved on this phone. Portal delivery is unconfirmed.');
  };

  const handleDistressPress = (type: SOSType) => {
    setSafetyStatus('DANGER');
    setActiveDistress(type);
    setShowSOSModal(false);
    if (onSOSTrigger) {
      onSOSTrigger(type);
    }
    Alert.alert(
      'Distress Broadcast Sent',
      `Emergency beacon: ${type}. Delivery to rescue teams is unconfirmed.`
    );
  };

  useEffect(() => {
    if (isRedZone && safetyStatus === 'UNKNOWN') {
      Notifications.scheduleNotificationAsync({
        content: {
          title: '🚨 Emergency: Are you safe?',
          body: 'You are in a RED Hazard Zone. Please open the app and confirm your safety, when possible.',
          sound: true,
        },
        trigger: null,
      });

      timerRef.current = setTimeout(() => {
        if (safetyStatus === 'UNKNOWN') {
          setSafetyStatus('DANGER');
          updateSafetyStatus(deviceId, 'DANGER');
          Alert.alert('Auto-Danger Triggered', 'No check-in received. Rescue dispatch is unconfirmed.');
        }
      }, 60000);
    }

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [isRedZone, safetyStatus]);

  // Semicircle SVG calculations
  const radius = 62;
  const cx = 95;
  const cy = 82;
  const angle = (Math.max(2, Math.min(prob, 100)) / 100) * 180;

  const polarToCartesian = (centerX: number, centerY: number, r: number, deg: number) => {
    const rad = ((deg - 180) * Math.PI) / 180.0;
    return { x: centerX + r * Math.cos(rad), y: centerY + r * Math.sin(rad) };
  };

  const describeArc = (x: number, y: number, r: number, startAngle: number, endAngle: number) => {
    const start = polarToCartesian(x, y, r, endAngle);
    const end = polarToCartesian(x, y, r, startAngle);
    const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
    return `M ${start.x} ${start.y} A ${r} ${r} 0 ${largeArcFlag} 0 ${end.x} ${end.y}`;
  };

  const bgArc = describeArc(cx, cy, radius, 0, 180);
  const activeArc = describeArc(cx, cy, radius, 0, Math.min(angle, 179.9));

  const gaugeColor = alertColor === 'RED' ? '#ef4444' : alertColor === 'ORANGE' ? '#f59e0b' : '#10b981';
  const riskTitle =
    alertColor === 'RED'
      ? 'CRITICAL FLOOD RISK'
      : alertColor === 'ORANGE'
      ? 'ELEVATED RISK ZONE'
      : 'REPORTED RISK';

  return (
    <>
      <ScrollView
        contentContainerStyle={styles.scrollContainer}
        showsVerticalScrollIndicator={false}
      >
        {/* 1. Top 2x2 Bento Action Cards Grid */}
        <View style={styles.bentoSection}>
          {/* Row 1 */}
          <View style={styles.bentoRow}>
            {/* Card 1: Maps */}
            <TouchableOpacity
              style={[styles.bentoCard, styles.bentoBlue]}
              onPress={() => onNavigate?.('map')}
              activeOpacity={0.84}
            >
              <View style={styles.bentoTop}>
                <Navigation size={26} color="#1E3A5F" strokeWidth={2} />
                <View style={styles.bentoArrow}>
                  <ArrowRight size={16} color="#1E3A5F" strokeWidth={2.3} />
                </View>
              </View>
              <View style={styles.bentoBottom}>
                <Text style={styles.bentoTitle}>Flood Map</Text>
                <Text style={styles.bentoSub}>Safe routes</Text>
              </View>
            </TouchableOpacity>

            {/* Card 2: Calls & Chat */}
            <TouchableOpacity
              style={[styles.bentoCard, styles.bentoLavender]}
              onPress={() => onNavigate?.('mesh')}
              activeOpacity={0.84}
            >
              <View style={styles.bentoTop}>
                <Radio size={26} color="#362B5A" strokeWidth={2} />
                <View style={styles.bentoArrow}>
                  <ArrowRight size={16} color="#362B5A" strokeWidth={2.3} />
                </View>
              </View>
              <View style={styles.bentoBottom}>
                <Text style={styles.bentoTitle}>Calls & Chat</Text>
                <Text style={styles.bentoSub}>Talk offline</Text>
              </View>
            </TouchableOpacity>
          </View>

          {/* Row 2 */}
          <View style={styles.bentoRow}>
            {/* Card 3: Missing Nearby (Promoted Main Feature!) */}
            <TouchableOpacity
              style={[
                styles.bentoCard,
                (silentLedgerStatus?.clusterCount ?? 0) > 0
                  ? styles.bentoRose
                  : (silentLedgerStatus?.silentCount ?? 0) > 0
                  ? styles.bentoSand
                  : { backgroundColor: '#DCFCE7', borderColor: '#BBF7D0' },
              ]}
              onPress={() => onNavigate?.('missing')}
              activeOpacity={0.84}
            >
              <View style={styles.bentoTop}>
                <ShieldCheck
                  size={26}
                  color={
                    (silentLedgerStatus?.clusterCount ?? 0) > 0
                      ? '#B91C1C'
                      : (silentLedgerStatus?.silentCount ?? 0) > 0
                      ? '#92400E'
                      : '#065F46'
                  }
                  strokeWidth={2}
                />
                <View style={styles.bentoArrow}>
                  <ArrowRight size={16} color="#065F46" strokeWidth={2.3} />
                </View>
              </View>
              <View style={styles.bentoBottom}>
                <Text style={styles.bentoTitle}>Missing</Text>
                <Text style={styles.bentoSub}>
                  {(silentLedgerStatus?.clusterCount ?? 0) > 0
                    ? `${silentLedgerStatus!.clusterCount} missing`
                    : (silentLedgerStatus?.silentCount ?? 0) > 0
                    ? `${silentLedgerStatus!.silentCount} went quiet`
                    : 'Everyone safe'}
                </Text>
              </View>
            </TouchableOpacity>

            {/* Card 4: SOS */}
            <TouchableOpacity
              style={[
                styles.bentoCard,
                styles.bentoRose,
                activeDistress && styles.bentoActiveRing,
              ]}
              onPress={() => setShowSOSModal(true)}
              activeOpacity={0.84}
            >
              <View style={styles.bentoTop}>
                <AlertTriangle size={26} color="#5C2420" strokeWidth={2} />
                <View style={styles.bentoArrow}>
                  <ArrowRight size={16} color="#5C2420" strokeWidth={2.3} />
                </View>
              </View>
              <View style={styles.bentoBottom}>
                <Text style={styles.bentoTitle}>SOS</Text>
                <Text style={styles.bentoSub}>Get help now</Text>
              </View>
            </TouchableOpacity>
          </View>
        </View>

        {/* 1.5. Flagship Hero Banner for Missing Nearby */}
        {(() => {
          const cluster = silentLedgerStatus?.clusterCount ?? 0;
          const silent = silentLedgerStatus?.silentCount ?? 0;
          const tracked = Math.max(silentLedgerStatus?.trackingCount ?? 0, peerCount);
          const isAlert = cluster > 0;
          const isQuiet = !isAlert && silent > 0;
          const bg = isAlert ? '#FEF2F2' : isQuiet ? '#FFFBEB' : '#ECFDF5';
          const border = isAlert ? '#FCA5A5' : isQuiet ? '#FCD34D' : '#A7F3D0';
          const accent = isAlert ? '#B91C1C' : isQuiet ? '#92400E' : '#065F46';
          return (
            <TouchableOpacity
              onPress={() => onNavigate?.('missing')}
              activeOpacity={0.86}
              style={{
                backgroundColor: bg,
                borderColor: border,
                borderWidth: 1.5,
                borderRadius: 24,
                marginHorizontal: 16,
                marginTop: 14,
                padding: 20,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 20, fontWeight: '900', color: accent, letterSpacing: -0.3 }}>
                    {isAlert
                      ? `${cluster} ${cluster === 1 ? 'Person' : 'People'} Missing`
                      : isQuiet
                      ? `${silent} ${silent === 1 ? 'Phone' : 'Phones'} Went Quiet`
                      : 'Everyone Safe Nearby'}
                  </Text>
                  <Text style={{ fontSize: 14, color: '#475569', fontWeight: '500', marginTop: 4 }}>
                    {isAlert
                      ? 'Tap to see last known location'
                      : tracked > 0
                      ? `Watching ${tracked} nearby ${tracked === 1 ? 'phone' : 'phones'}`
                      : 'Monitors nearby phones automatically'}
                  </Text>
                </View>
                <View
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 22,
                    backgroundColor: '#FFFFFF',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {isAlert ? (
                    <ShieldAlert size={24} color="#DC2626" />
                  ) : (
                    <ShieldCheck size={24} color={isQuiet ? '#D97706' : '#059669'} />
                  )}
                </View>
              </View>
              <View
                style={{
                  backgroundColor: isAlert ? '#DC2626' : '#0F172A',
                  borderRadius: 14,
                  paddingVertical: 12,
                  alignItems: 'center',
                }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 14.5, fontWeight: '800' }}>
                  {isAlert ? 'Open Missing Locations' : 'Open Missing Tracker'}
                </Text>
              </View>
            </TouchableOpacity>
          );
        })()}

        {/* 2. Clean Local safety check-in Card (no barometer, no background readout, no sensor jargon) */}
        <View style={styles.scoreCard}>
          <View style={styles.scoreHeader}>
            <Text style={styles.scoreTitle}>Safety Check-In</Text>
            <Text style={styles.scoreSubtitle}>{prediction ? zoneName : 'Let nearby phones know you are okay'}</Text>
          </View>

          <TouchableOpacity
            style={[
              styles.charcoalPillBtn,
              safetyStatus === 'SAFE' && styles.charcoalPillSafe,
              safetyStatus === 'DANGER' && styles.charcoalPillDanger,
            ]}
            onPress={markAsSafe}
            activeOpacity={0.88}
          >
            <Text style={styles.charcoalPillText}>
              {safetyStatus === 'SAFE'
                ? 'Marked safe'
                : safetyStatus === 'DANGER'
                ? 'Distress active — Tap if safe'
                : 'Mark myself safe'}
            </Text>
          </TouchableOpacity>

          {safetyStatus === 'SAFE' && (
            <View style={styles.verifiedOutputCard}>
              <View style={styles.verifiedBadgeRow}>
                <CheckCircle2 size={18} color="#059669" strokeWidth={2.5} />
                <Text style={styles.verifiedOutputTitle}>Safe</Text>
              </View>
              <Text style={styles.verifiedOutputMeta}>
                {verifiedTimestamp || 'Just now'}
              </Text>
            </View>
          )}

          {prediction && (
            <>
              <View style={styles.gaugeContainer}>
                <Svg width={190} height={100} viewBox="0 0 190 100">
                  <Path d={bgArc} fill="none" stroke="#E8ECE2" strokeWidth={14} strokeLinecap="round" />
                  <Path d={activeArc} fill="none" stroke={gaugeColor} strokeWidth={14} strokeLinecap="round" />
                </Svg>
                <View style={styles.gaugeCenter}>
                  <Text style={styles.gaugePercent}>{prob}%</Text>
                  <Text style={styles.gaugeLabel}>Flood risk</Text>
                </View>
              </View>
              <View style={[styles.riskPill, { backgroundColor: gaugeColor + '18' }]}>
                <Droplets size={12} color={gaugeColor} style={{ marginRight: 4 }} />
                <Text style={[styles.riskPillText, { color: gaugeColor }]}>{riskTitle}</Text>
              </View>
            </>
          )}
        </View>

        {/* 3. Alerts Strip */}
        <TouchableOpacity
          style={styles.foodWaterCard}
          onPress={() => onNavigate?.('directives')}
          activeOpacity={0.85}
        >
          <View style={styles.foodWaterLeft}>
            <View style={[styles.foodWaterIconCircle, { backgroundColor: '#FEF3C7' }]}>
              <ShieldAlert size={20} color="#B45309" />
            </View>
            <View>
              <Text style={styles.foodWaterTitle}>Safety Updates</Text>
              <Text style={styles.foodWaterSub}>Local alerts & tips</Text>
            </View>
          </View>
          <View style={styles.bentoArrow}>
            <ArrowRight size={16} color="#B45309" strokeWidth={2.3} />
          </View>
        </TouchableOpacity>

        {/* 4. Food & Water Strip */}
        <TouchableOpacity
          style={[
            styles.foodWaterCard,
            activeDistress === 'FOOD_WATER' && styles.bentoActiveRing,
          ]}
          onPress={() => handleDistressPress('FOOD_WATER')}
          activeOpacity={0.85}
        >
          <View style={styles.foodWaterLeft}>
            <View style={styles.foodWaterIconCircle}>
              <Utensils size={20} color="#0891b2" />
            </View>
            <View>
              <Text style={styles.foodWaterTitle}>Food & Water</Text>
              <Text style={styles.foodWaterSub}>Request supplies</Text>
            </View>
          </View>
          <View style={styles.bentoArrow}>
            <ArrowRight size={16} color="#0891b2" strokeWidth={2.3} />
          </View>
        </TouchableOpacity>

        {/* 5. Nearby People */}
        <NearbyVictimsHelpCard
          onCallVictim={(peer) => onCallPeer?.(peer)}
          onMessageVictim={() => onNavigate?.('mesh')}
        />

        <View style={styles.bottomSpacer} />
      </ScrollView>

      {/* Emergency Distress SOS Triage Modal */}
      <Modal
        visible={showSOSModal}
        transparent
        animationType="slide"
        onRequestClose={() => setShowSOSModal(false)}
      >
        <TouchableWithoutFeedback onPress={() => setShowSOSModal(false)}>
          <View style={styles.sosModalOverlay}>
            <TouchableWithoutFeedback>
              <View style={styles.sosModalSheet}>
                <View style={styles.sosModalHandle} />
                
                {/* Header */}
                <View style={styles.sosModalHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.sosModalTitle}>Emergency SOS</Text>
                    <Text style={styles.sosModalSubtitle}>
                      Choose what you need
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={styles.sosModalCloseBtn}
                    onPress={() => setShowSOSModal(false)}
                    activeOpacity={0.8}
                  >
                    <X size={18} color="#5A6570" />
                  </TouchableOpacity>
                </View>

                {/* 5 Distress Action Cards */}
                <View style={styles.sosOptionsList}>
                  {/* Option 1: Trapped */}
                  <TouchableOpacity
                    style={[styles.sosOptionCard, { backgroundColor: '#EBE5D8', borderColor: '#DCD4C4' }]}
                    onPress={() => handleDistressPress('TRAPPED')}
                    activeOpacity={0.84}
                  >
                    <View style={styles.sosOptionLeft}>
                      <View style={[styles.sosOptionIconCircle, { backgroundColor: '#FFFFFF' }]}>
                        <AlertTriangle size={20} color="#45382A" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sosOptionTitle}>Trapped</Text>
                        <Text style={styles.sosOptionSub}>Trapped, debris, or flood isolation</Text>
                      </View>
                    </View>
                    <View style={styles.bentoArrow}>
                      <ArrowRight size={15} color="#45382A" strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>

                  {/* Option 2: Medical */}
                  <TouchableOpacity
                    style={[styles.sosOptionCard, { backgroundColor: '#CFDEEA', borderColor: '#BED0DE' }]}
                    onPress={() => handleDistressPress('MEDICAL')}
                    activeOpacity={0.84}
                  >
                    <View style={styles.sosOptionLeft}>
                      <View style={[styles.sosOptionIconCircle, { backgroundColor: '#FFFFFF' }]}>
                        <HeartPulse size={20} color="#253545" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sosOptionTitle}>Medical Emergency</Text>
                        <Text style={styles.sosOptionSub}>Severe injury, cardiac, or paramedic first aid needed</Text>
                      </View>
                    </View>
                    <View style={styles.bentoArrow}>
                      <ArrowRight size={15} color="#253545" strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>

                  {/* Option 3: Evacuate */}
                  <TouchableOpacity
                    style={[styles.sosOptionCard, { backgroundColor: '#F0DDD6', borderColor: '#E5C9C0' }]}
                    onPress={() => handleDistressPress('EVACUATION')}
                    activeOpacity={0.84}
                  >
                    <View style={styles.sosOptionLeft}>
                      <View style={[styles.sosOptionIconCircle, { backgroundColor: '#FFFFFF' }]}>
                        <Navigation size={20} color="#4A2E28" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sosOptionTitle}>Evacuation Request</Text>
                        <Text style={styles.sosOptionSub}>Request rescue boats, transport to high-ground haven</Text>
                      </View>
                    </View>
                    <View style={styles.bentoArrow}>
                      <ArrowRight size={15} color="#4A2E28" strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>

                  {/* Option 4: Food & Water */}
                  <TouchableOpacity
                    style={[styles.sosOptionCard, { backgroundColor: '#D8E8F0', borderColor: '#C4DAE5' }]}
                    onPress={() => handleDistressPress('FOOD_WATER')}
                    activeOpacity={0.84}
                  >
                    <View style={styles.sosOptionLeft}>
                      <View style={[styles.sosOptionIconCircle, { backgroundColor: '#FFFFFF' }]}>
                        <Utensils size={20} color="#1E3E4D" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sosOptionTitle}>Food & Water Relief</Text>
                        <Text style={styles.sosOptionSub}>Drinking water, rations, and emergency supplies</Text>
                      </View>
                    </View>
                    <View style={styles.bentoArrow}>
                      <ArrowRight size={15} color="#1E3E4D" strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>

                  {/* Option 5: I Am Safe */}
                  <TouchableOpacity
                    style={[styles.sosOptionCard, { backgroundColor: '#D8E6D5', borderColor: '#C5D8C1' }]}
                    onPress={markAsSafe}
                    activeOpacity={0.84}
                  >
                    <View style={styles.sosOptionLeft}>
                      <View style={[styles.sosOptionIconCircle, { backgroundColor: '#FFFFFF' }]}>
                        <ShieldCheck size={20} color="#2A402D" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.sosOptionTitle}>I Am Safe</Text>
                        <Text style={styles.sosOptionSub}>Cancel distress & confirm well-being with Civil Defense</Text>
                      </View>
                    </View>
                    <View style={styles.bentoArrow}>
                      <ArrowRight size={15} color="#2A402D" strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>
                </View>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>
    </>
  );
};

const styles = StyleSheet.create({
  scrollContainer: {
    paddingBottom: 40,
    backgroundColor: '#F8F9F5',
  },
  bottomSpacer: {
    height: 120,
  },

  /* 2x2 Bento Action Cards Grid */
  bentoSection: {
    paddingHorizontal: 16,
    paddingTop: 16,
    gap: 12,
  },
  bentoRow: {
    flexDirection: 'row',
    gap: 12,
  },
  bentoCard: {
    flex: 1,
    height: 146,
    borderRadius: 26,
    padding: 18,
    justifyContent: 'space-between',
    borderWidth: 1,
    borderColor: 'rgba(0,0,0,0.03)',
  },
  bentoSand: {
    backgroundColor: '#EBE5D8',
    borderColor: '#DCD4C4',
  },
  bentoSage: {
    backgroundColor: '#D8E6D5',
    borderColor: '#C5D8C1',
  },
  bentoBlue: {
    backgroundColor: '#CFDEEA',
    borderColor: '#BED0DE',
  },
  bentoRose: {
    backgroundColor: '#F7D8D5',
    borderColor: '#EBBFB9',
  },
  bentoLavender: {
    backgroundColor: '#E2DFEE',
    borderColor: '#D2CEDE',
  },
  bentoActiveRing: {
    borderWidth: 2,
    borderColor: '#dc2626',
    transform: [{ scale: 0.98 }],
  },
  bentoActiveRingSafe: {
    borderWidth: 2,
    borderColor: '#059669',
    transform: [{ scale: 0.98 }],
  },
  bentoTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  bentoArrow: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  bentoBottom: {
    gap: 3,
  },
  bentoTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#1C1F24',
    letterSpacing: -0.3,
  },
  bentoSub: {
    fontSize: 12,
    fontWeight: '500',
    color: '#55606A',
    lineHeight: 15,
  },

  /* Local safety check-in Card */
  scoreCard: {
    marginHorizontal: 16,
    marginTop: 14,
    padding: 22,
    backgroundColor: '#FFFFFF',
    borderRadius: 28,
    borderWidth: 1,
    borderColor: '#E8EBE2',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  scoreHeader: {
    marginBottom: 16,
  },
  scoreTitle: {
    fontSize: 19,
    fontWeight: '800',
    color: '#1C1F24',
    letterSpacing: -0.3,
  },
  scoreSubtitle: {
    fontSize: 12,
    fontWeight: '500',
    color: '#707A84',
    marginTop: 2,
  },

  /* Solid Charcoal Black Pill Button */
  charcoalPillBtn: {
    backgroundColor: '#1E2124',
    borderRadius: 9999,
    paddingVertical: 15,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.12,
    shadowRadius: 5,
    elevation: 2,
  },
  charcoalPillSafe: {
    backgroundColor: '#059669',
  },
  charcoalPillDanger: {
    backgroundColor: '#dc2626',
  },
  charcoalPillText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.1,
  },

  /* Gauge */
  gaugeContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 20,
    marginBottom: 6,
  },
  gaugeCenter: {
    position: 'absolute',
    bottom: 0,
    alignItems: 'center',
  },
  gaugePercent: {
    fontSize: 34,
    fontWeight: '900',
    color: '#1C1F24',
    letterSpacing: -0.5,
  },
  gaugeLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#707A84',
    marginTop: -2,
  },

  riskPill: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 14,
    marginTop: 10,
    marginBottom: 18,
  },
  riskPillText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.4,
  },

  /* 4-Quadrant Metric Layout */
  metricsQuadrant: {
    marginTop: 12,
    backgroundColor: '#F8F9F5',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  quadrantRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  quadrantCell: {
    flex: 1,
  },
  quadrantRight: {
    alignItems: 'flex-end',
  },
  quadrantVal: {
    fontSize: 14,
    fontWeight: '800',
    color: '#1C1F24',
  },
  quadrantLabel: {
    fontSize: 11,
    fontWeight: '500',
    color: '#707A84',
    marginTop: 1,
  },

  /* Food & Water Relief Strip */
  foodWaterCard: {
    marginHorizontal: 16,
    marginTop: 12,
    padding: 16,
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    borderWidth: 1,
    borderColor: '#E8EBE2',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  foodWaterLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
  },
  foodWaterIconCircle: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#ECFEFF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#CFFAFE',
  },
  foodWaterTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: '#1C1F24',
  },
  foodWaterSub: {
    fontSize: 11,
    fontWeight: '500',
    color: '#64748b',
    marginTop: 1,
  },

  /* Haven Card */
  havenCard: {
    marginHorizontal: 16,
    marginTop: 12,
    padding: 18,
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  havenTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  havenIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#F0F9FF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#E0F2FE',
  },
  havenBadge: {
    fontSize: 10,
    fontWeight: '800',
    color: '#0284c7',
    letterSpacing: 0.5,
  },
  havenTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: '#1C1F24',
    marginTop: 2,
  },
  havenSub: {
    fontSize: 11,
    color: '#64748b',
    marginTop: 1,
  },
  havenStatsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: '#F8F9F5',
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  havenStat: {
    alignItems: 'center',
  },
  havenStatVal: {
    fontSize: 13,
    fontWeight: '800',
    color: '#1C1F24',
  },
  havenStatLabel: {
    fontSize: 10,
    fontWeight: '500',
    color: '#707A84',
    marginTop: 1,
  },

  /* SOS Triage Modal */
  sosModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(28, 31, 36, 0.55)',
    justifyContent: 'flex-end',
  },
  sosModalSheet: {
    backgroundColor: '#F8F9F5',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 36,
  },
  sosModalHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#D1D5DB',
    alignSelf: 'center',
    marginBottom: 14,
  },
  sosModalHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  sosModalTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#1C1F24',
  },
  sosModalSubtitle: {
    fontSize: 12,
    fontWeight: '500',
    color: '#5A6570',
    marginTop: 2,
    lineHeight: 16,
  },
  sosModalCloseBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#E8EBE2',
    marginLeft: 12,
  },
  sosOptionsList: {
    gap: 10,
  },
  sosOptionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: 18,
    borderWidth: 1,
  },
  sosOptionLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    marginRight: 10,
  },
  sosOptionIconCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  },
  sosOptionTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: '#1C1F24',
  },
  sosOptionSub: {
    fontSize: 11,
    fontWeight: '500',
    color: '#5A6570',
    marginTop: 1,
  },
  verifiedOutputCard: {
    backgroundColor: '#ECFDF5',
    borderColor: '#A7F3D0',
    borderWidth: 1.5,
    borderRadius: 18,
    padding: 14,
    marginTop: 12,
    marginBottom: 6,
    width: '100%',
  },
  verifiedBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  verifiedOutputTitle: {
    color: '#065F46',
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.6,
  },
  verifiedOutputSubtitle: {
    color: '#047857',
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  verifiedOutputMeta: {
    color: '#059669',
    fontSize: 11,
    fontWeight: '700',
    marginTop: 6,
  },
  havenRedirectBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1E2124',
    borderRadius: 16,
    paddingVertical: 12,
    paddingHorizontal: 16,
    gap: 8,
    marginTop: 14,
  },
  havenRedirectText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '800',
  },
});

