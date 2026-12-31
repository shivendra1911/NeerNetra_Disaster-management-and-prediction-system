import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Share,
  Alert,
} from 'react-native';
import {
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  MapPin,
  Share2,
  BatteryLow,
  Users,
  Radio,
  CheckCircle2,
  Clock,
} from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SilentLedgerStatus, SilentLedgerEntry } from '../services/gattServerBridge';
import { friendlyName, formatRelativeTime } from '../services/friendlyName';

interface MissingScreenProps {
  status: SilentLedgerStatus | null;
  peerCount: number;
  onShowOnMap: (coords: { lat: number; lng: number }) => void;
  onOpenMesh: () => void;
}

const causeMeta = (cause: SilentLedgerEntry['cause']) => {
  switch (cause) {
    case 'SILENT_CLUSTER':
      return { label: 'Missing', bg: '#FEE2E2', border: '#FCA5A5', color: '#B91C1C', urgent: true };
    case 'SUSPECT_SILENT':
      return { label: 'Went quiet', bg: '#FEF3C7', border: '#FCD34D', color: '#92400E', urgent: true };
    case 'BATTERY_DEAD':
      return { label: 'Low battery', bg: '#F1F5F9', border: '#CBD5E1', color: '#475569', urgent: false };
    case 'LEFT_RANGE':
    default:
      return { label: 'Left area', bg: '#EFF6FF', border: '#BFDBFE', color: '#1D4ED8', urgent: false };
  }
};

export const MissingScreen: React.FC<MissingScreenProps> = ({
  status,
  peerCount,
  onShowOnMap,
  onOpenMesh,
}) => {
  const insets = useSafeAreaInsets();
  const entries = status?.entries ?? [];
  const tracking = Math.max(status?.trackingCount ?? 0, peerCount);
  const clusterCount = status?.clusterCount ?? 0;
  const silentCount = status?.silentCount ?? 0;
  const explainedCount = (status?.batteryDeadCount ?? 0) + (status?.leftRangeCount ?? 0);
  const selfIsolated = Boolean(status?.selfIsolated);

  // Urgent entries first, then explained entries
  const sortedEntries = [...entries].sort((a, b) => {
    const rank = (c: SilentLedgerEntry['cause']) =>
      c === 'SILENT_CLUSTER' ? 0 : c === 'SUSPECT_SILENT' ? 1 : c === 'BATTERY_DEAD' ? 2 : 3;
    const diff = rank(a.cause) - rank(b.cause);
    return diff !== 0 ? diff : b.detectedMs - a.detectedMs;
  });

  const isAlert = clusterCount > 0;
  const isQuiet = !isAlert && silentCount > 0;

  const heroBg = isAlert ? '#FEF2F2' : isQuiet ? '#FFFBEB' : selfIsolated ? '#EFF6FF' : '#ECFDF5';
  const heroBorder = isAlert ? '#FCA5A5' : isQuiet ? '#FCD34D' : selfIsolated ? '#BFDBFE' : '#A7F3D0';
  const heroColor = isAlert ? '#B91C1C' : isQuiet ? '#92400E' : selfIsolated ? '#1D4ED8' : '#065F46';

  const heroTitle = isAlert
    ? `${clusterCount} ${clusterCount === 1 ? 'Person' : 'People'} Missing`
    : isQuiet
    ? `${silentCount} ${silentCount === 1 ? 'Phone' : 'Phones'} Went Quiet`
    : selfIsolated
    ? 'Signal Paused'
    : 'Everyone Safe Nearby';

  const heroSubtitle = isAlert
    ? 'Multiple phones stopped responding together.'
    : isQuiet
    ? 'Check their last known location below.'
    : selfIsolated
    ? 'All nearby connections dropped at once — checking your signal.'
    : tracking > 0
    ? `Quietly watching ${tracking} nearby ${tracking === 1 ? 'phone' : 'phones'}.`
    : 'Ready to watch nearby phones automatically.';

  const handleShare = async (entry: SilentLedgerEntry) => {
    const name = friendlyName(entry.victimName, 'Nearby person');
    const hasGps = Math.abs(entry.lat) > 0.001 || Math.abs(entry.lng) > 0.001;
    const meta = causeMeta(entry.cause);
    const lines = [
      `NeerNetra Alert: ${name} (${meta.label})`,
      entry.lastBat > 0 ? `Last battery: ${entry.lastBat}%` : null,
      `Last seen: ${formatRelativeTime(entry.lastSeenMs)}`,
      entry.shockCorroborated ? 'Sharp shock felt around the same time.' : null,
      hasGps ? `Location: https://maps.google.com/?q=${entry.lat.toFixed(5)},${entry.lng.toFixed(5)}` : 'Location: No GPS fix recorded.',
    ].filter(Boolean);
    try {
      await Share.share({ message: lines.join('\n') });
    } catch {
      Alert.alert('Could not share');
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
      {/* Flagship Hero Status Card */}
      <View style={[styles.heroCard, { backgroundColor: heroBg, borderColor: heroBorder }]}>
        <View style={[styles.heroIconWrap, { backgroundColor: '#FFFFFF' }]}>
          {isAlert ? (
            <ShieldAlert size={36} color="#DC2626" />
          ) : isQuiet ? (
            <AlertTriangle size={36} color="#D97706" />
          ) : (
            <ShieldCheck size={36} color={selfIsolated ? '#2563EB' : '#059669'} />
          )}
        </View>
        <Text style={[styles.heroTitle, { color: heroColor }]}>{heroTitle}</Text>
        <Text style={styles.heroSub}>{heroSubtitle}</Text>

        {/* Big Clear Action */}
        <TouchableOpacity
          style={[styles.heroBtn, { backgroundColor: isAlert ? '#DC2626' : '#0F172A' }]}
          onPress={onOpenMesh}
          activeOpacity={0.86}
        >
          <Radio size={18} color="#FFFFFF" />
          <Text style={styles.heroBtnText}>View Nearby Phones</Text>
        </TouchableOpacity>
      </View>

      {/* Big Readable Summary Row */}
      <View style={styles.statsRow}>
        <View style={styles.statCard}>
          <Users size={20} color="#0F766E" />
          <Text style={styles.statNum}>{tracking}</Text>
          <Text style={styles.statLabel}>Nearby</Text>
        </View>
        <View style={[styles.statCard, silentCount > 0 && styles.statCardAlert]}>
          <ShieldAlert size={20} color={silentCount > 0 ? '#DC2626' : '#64748B'} />
          <Text style={[styles.statNum, silentCount > 0 && { color: '#B91C1C' }]}>{silentCount}</Text>
          <Text style={styles.statLabel}>Missing</Text>
        </View>
        <View style={styles.statCard}>
          <BatteryLow size={20} color="#475569" />
          <Text style={styles.statNum}>{explainedCount}</Text>
          <Text style={styles.statLabel}>Explained</Text>
        </View>
      </View>

      {/* Events List */}
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle}>Recent Activity</Text>
        {sortedEntries.length > 0 && (
          <Text style={styles.sectionCount}>{sortedEntries.length}</Text>
        )}
      </View>

      {sortedEntries.length === 0 ? (
        <View style={styles.emptyCard}>
          <CheckCircle2 size={32} color="#059669" />
          <Text style={styles.emptyTitle}>Nothing to worry about</Text>
          <Text style={styles.emptySub}>
            If healthy nearby phones suddenly stop responding after a shock, their last location will appear right here automatically.
          </Text>
        </View>
      ) : (
        <View style={styles.list}>
          {sortedEntries.map((entry) => {
            const meta = causeMeta(entry.cause);
            const hasGps = Math.abs(entry.lat) > 0.001 || Math.abs(entry.lng) > 0.001;
            const name = friendlyName(entry.victimName, 'Nearby person');
            return (
              <View
                key={entry.victimId}
                style={[styles.entryCard, meta.urgent && styles.entryCardUrgent]}
              >
                <View style={styles.entryTop}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.entryName}>{name}</Text>
                    <View style={styles.metaLine}>
                      <Clock size={13} color="#64748B" />
                      <Text style={styles.entryMeta}>
                        {formatRelativeTime(entry.lastSeenMs)}
                        {entry.lastBat > 0 ? ` · ${entry.lastBat}% battery` : ''}
                      </Text>
                    </View>
                  </View>
                  <View style={[styles.badge, { backgroundColor: meta.bg, borderColor: meta.border }]}>
                    <Text style={[styles.badgeText, { color: meta.color }]}>{meta.label}</Text>
                  </View>
                </View>

                {(entry.shockCorroborated || entry.witnessCount > 1 || !hasGps) && (
                  <View style={styles.chipRow}>
                    {entry.shockCorroborated && (
                      <View style={styles.warnTag}>
                        <Text style={styles.warnTagText}>Shock felt</Text>
                      </View>
                    )}
                    {entry.witnessCount > 1 && (
                      <View style={styles.infoTag}>
                        <Text style={styles.infoTagText}>Seen by {entry.witnessCount} phones</Text>
                      </View>
                    )}
                    {!hasGps && (
                      <View style={styles.infoTag}>
                        <Text style={styles.infoTagText}>No GPS saved</Text>
                      </View>
                    )}
                  </View>
                )}

                <View style={styles.entryActions}>
                  {hasGps && (
                    <TouchableOpacity
                      style={[styles.actionBtn, styles.primaryAction]}
                      onPress={() => onShowOnMap({ lat: entry.lat, lng: entry.lng })}
                      activeOpacity={0.85}
                    >
                      <MapPin size={16} color="#FFFFFF" />
                      <Text style={styles.primaryActionText}>Route on Map</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    style={[styles.actionBtn, styles.secondaryAction]}
                    onPress={() => handleShare(entry)}
                    activeOpacity={0.85}
                  >
                    <Share2 size={16} color="#0F172A" />
                    <Text style={styles.secondaryActionText}>Share Info</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
        </View>
      )}

      {/* Clean Calm Reassurance Strip */}
      <View style={styles.rulesCard}>
        <Text style={styles.rulesTitle}>How we avoid false alarms</Text>
        <View style={styles.ruleRow}>
          <CheckCircle2 size={16} color="#059669" />
          <Text style={styles.ruleText}>Low battery phones are marked separately</Text>
        </View>
        <View style={styles.ruleRow}>
          <CheckCircle2 size={16} color="#059669" />
          <Text style={styles.ruleText}>Walking away calmly is ignored</Text>
        </View>
        <View style={styles.ruleRow}>
          <CheckCircle2 size={16} color="#059669" />
          <Text style={styles.ruleText}>Works fully offline with nearby phones</Text>
        </View>
      </View>

      <View style={{ height: Math.max(insets.bottom, 24) + 32 }} />
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  scroll: {
    padding: 16,
    gap: 14,
  },
  heroCard: {
    borderRadius: 28,
    padding: 24,
    borderWidth: 1.5,
    alignItems: 'center',
    gap: 10,
  },
  heroIconWrap: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#0F172A',
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
    marginBottom: 4,
  },
  heroTitle: {
    fontSize: 26,
    fontWeight: '900',
    letterSpacing: -0.5,
    textAlign: 'center',
  },
  heroSub: {
    fontSize: 15,
    color: '#475569',
    fontWeight: '500',
    textAlign: 'center',
    lineHeight: 21,
    paddingHorizontal: 8,
  },
  heroBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    paddingHorizontal: 22,
    paddingVertical: 12,
    borderRadius: 999,
    marginTop: 6,
    width: '100%',
  },
  heroBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  statsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  statCard: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    paddingVertical: 16,
    paddingHorizontal: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#E5E7EB',
    gap: 4,
  },
  statCardAlert: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FCA5A5',
  },
  statNum: {
    fontSize: 28,
    fontWeight: '900',
    color: '#0F172A',
    letterSpacing: -0.5,
  },
  statLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#64748B',
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
  },
  sectionCount: {
    fontSize: 13,
    fontWeight: '800',
    color: '#64748B',
    backgroundColor: '#E2E8F0',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 999,
  },
  emptyCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 24,
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
    marginTop: 4,
  },
  emptySub: {
    fontSize: 14,
    color: '#64748B',
    textAlign: 'center',
    lineHeight: 20,
  },
  list: {
    gap: 12,
  },
  entryCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 18,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 12,
  },
  entryCardUrgent: {
    borderColor: '#FCA5A5',
    backgroundColor: '#FFFCFC',
  },
  entryTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  entryName: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 4,
  },
  entryMeta: {
    fontSize: 13.5,
    color: '#64748B',
    fontWeight: '500',
  },
  badge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  badgeText: {
    fontSize: 12.5,
    fontWeight: '800',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  warnTag: {
    backgroundColor: '#FEE2E2',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  warnTagText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#B91C1C',
  },
  infoTag: {
    backgroundColor: '#F1F5F9',
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  infoTagText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  entryActions: {
    flexDirection: 'row',
    gap: 10,
  },
  actionBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  primaryAction: {
    backgroundColor: '#0284C7',
  },
  primaryActionText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
  },
  secondaryAction: {
    backgroundColor: '#F1F5F9',
  },
  secondaryActionText: {
    color: '#0F172A',
    fontSize: 14,
    fontWeight: '800',
  },
  rulesCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    padding: 18,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    gap: 10,
  },
  rulesTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0F172A',
    marginBottom: 2,
  },
  ruleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  ruleText: {
    fontSize: 14,
    color: '#475569',
    fontWeight: '500',
    flex: 1,
  },
});
