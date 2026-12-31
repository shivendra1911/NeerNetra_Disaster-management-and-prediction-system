import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { Phone, MessageSquare, Users } from 'lucide-react-native';
import { MeshPeer, SOSStatus } from '../types';
import { meshEngine } from '../services/bluetoothMesh';
import { friendlyName } from '../services/friendlyName';

interface NearbyVictimsHelpCardProps {
  onCallVictim?: (peer: MeshPeer) => void;
  onMessageVictim?: (peer: MeshPeer) => void;
  isDisasterConfirmed?: boolean;
}

const statusColor = (status?: SOSStatus) => {
  if (status === 'SOS') return '#dc2626';
  if (status === 'HELPING') return '#2563eb';
  return '#059669';
};

const statusLabel = (peer: MeshPeer) => {
  if (!peer.status || peer.status === 'SAFE') return 'Safe';
  if (peer.status === 'SOS') return 'Needs help';
  if (peer.status === 'IDLE' || peer.status === 'PREVIOUSLY_SEEN') return 'Offline';
  return 'Helping';
};

export const NearbyVictimsHelpCard: React.FC<NearbyVictimsHelpCardProps> = ({
  onCallVictim,
  onMessageVictim,
}) => {
  const [peers, setPeers] = useState<MeshPeer[]>([]);
  const [filter, setFilter] = useState<'ALL' | 'SOS'>('ALL');

  useEffect(() => {
    setPeers(meshEngine.getConnectedPeers());
    const unsub = (meshEngine as any).subscribePeers
      ? (meshEngine as any).subscribePeers((updatedPeers: MeshPeer[]) => {
          setPeers([...updatedPeers]);
        })
      : undefined;
    const interval = setInterval(() => {
      setPeers(meshEngine.getConnectedPeers());
    }, 5000);
    return () => {
      clearInterval(interval);
      if (unsub) unsub();
    };
  }, []);

  const filtered = peers.filter((p) => (filter === 'SOS' ? p.status === 'SOS' : true));
  const sosCount = peers.filter((p) => p.status === 'SOS').length;

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Users size={20} color="#0F766E" />
          <View>
            <Text style={styles.title}>People Nearby</Text>
            <Text style={styles.subtitle}>
              {peers.length === 0 ? 'Looking around…' : `${peers.length} in range`}
            </Text>
          </View>
        </View>

        {peers.length > 0 && (
          <View style={styles.filterGroup}>
            <TouchableOpacity
              style={[styles.filterPill, filter === 'ALL' && styles.filterActive]}
              onPress={() => setFilter('ALL')}
            >
              <Text style={[styles.filterText, filter === 'ALL' && styles.filterTextActive]}>All</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.filterPill, filter === 'SOS' && styles.filterActiveRed]}
              onPress={() => setFilter('SOS')}
            >
              <Text style={[styles.filterText, filter === 'SOS' && styles.filterTextWhite]}>
                {sosCount > 0 ? `Help (${sosCount})` : 'Help'}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      <View style={styles.list}>
        {filtered.length === 0 ? (
          <View style={styles.emptyState}>
            <Text style={styles.emptyText}>
              {filter === 'SOS' ? 'No help requests nearby' : 'No phones found nearby yet'}
            </Text>
          </View>
        ) : (
          filtered.map((peer) => {
            const color = statusColor(peer.status);
            const name = friendlyName(peer.name, 'Nearby phone');
            const hops = peer.hopCount || 1;
            const rangeText = hops <= 1 ? 'Close by' : `${hops} phones away`;
            return (
              <View
                key={peer.id}
                style={[styles.itemCard, peer.status === 'SOS' && styles.dangerCard]}
              >
                <View style={styles.itemTop}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.peerName} numberOfLines={1}>{name}</Text>
                    <Text style={styles.metaText}>{rangeText}</Text>
                  </View>
                  <View style={[styles.statusBadge, { backgroundColor: color + '18', borderColor: color + '55' }]}>
                    <Text style={[styles.statusText, { color }]}>{statusLabel(peer)}</Text>
                  </View>
                </View>

                <View style={styles.actionRow}>
                  <TouchableOpacity
                    style={styles.callBtn}
                    onPress={() => {
                      if (onCallVictim) onCallVictim(peer);
                      else meshEngine.initiateCall(peer.id, name).catch(() => {});
                    }}
                    activeOpacity={0.82}
                  >
                    <Phone size={16} color="#FFFFFF" />
                    <Text style={styles.callBtnText}>Call</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.msgBtn}
                    onPress={() => onMessageVictim?.(peer)}
                    activeOpacity={0.82}
                  >
                    <MessageSquare size={16} color="#0F172A" />
                    <Text style={styles.msgBtnText}>Message</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 24,
    padding: 18,
    marginHorizontal: 16,
    marginVertical: 8,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    gap: 12,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  title: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
  },
  subtitle: {
    fontSize: 13,
    color: '#64748B',
    fontWeight: '500',
  },
  filterGroup: {
    flexDirection: 'row',
    backgroundColor: '#F1F5F9',
    borderRadius: 12,
    padding: 3,
    gap: 2,
  },
  filterPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 9,
  },
  filterActive: { backgroundColor: '#0F172A' },
  filterActiveRed: { backgroundColor: '#DC2626' },
  filterText: { fontSize: 13, fontWeight: '700', color: '#475569' },
  filterTextActive: { color: '#FFFFFF' },
  filterTextWhite: { color: '#FFFFFF' },
  list: { gap: 10 },
  emptyState: { paddingVertical: 14, alignItems: 'center' },
  emptyText: { fontSize: 14, color: '#64748B', fontWeight: '500' },
  itemCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 18,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 12,
  },
  dangerCard: {
    backgroundColor: '#FEF2F2',
    borderColor: '#FCA5A5',
  },
  itemTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  peerName: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  metaText: { fontSize: 13, color: '#64748B', fontWeight: '500', marginTop: 2 },
  statusBadge: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusText: { fontSize: 12, fontWeight: '800' },
  actionRow: { flexDirection: 'row', gap: 10 },
  callBtn: {
    flex: 1,
    minHeight: 44,
    backgroundColor: '#059669',
    borderRadius: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  callBtnText: { color: '#FFFFFF', fontSize: 14, fontWeight: '800' },
  msgBtn: {
    flex: 1,
    minHeight: 44,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
  },
  msgBtnText: { color: '#0F172A', fontSize: 14, fontWeight: '800' },
});
