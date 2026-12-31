import { RelayGuide, validNode } from '../components/RelayGuide';
import React, { useState, useEffect } from 'react';
import {
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  Text,
  Alert,
  Modal,
  FlatList,
  TextInput,
  Linking,
  Share,
  TouchableWithoutFeedback,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import { BluetoothWalkieTalkie } from '../components/BluetoothWalkieTalkie';
import { NearbyVictimsHelpCard } from '../components/NearbyVictimsHelpCard';
import { MeshRelayFeed } from '../components/MeshRelayFeed';
import {
  PhoneCall,
  MessageCircle,
  Activity,
  Radio,
  Phone,
  Bluetooth,
  Send,
  X,
  Mic,
  Wifi,
  Trash2,
  Database,
  RefreshCw,
} from 'lucide-react-native';
import { MeshPeer } from '../types';
import { meshEngine, isMockOrFalsePeer } from '../services/bluetoothMesh';
import { fetchNearbyCitizens, NearbyCitizen } from '../services/api';
import {
  DtnCacheStatus,
  SilentLedgerStatus,
  getBleOnlyMode,
  getLocalNodeId,
  checkBleRoute, subscribeToNativeMessageAck,
  setBleOnlyMode,
  getDtnCacheStatus,
  getSilentLedgerStatus,
  setDisasterCacheMode,
  flushDtnCacheNow,
  clearDtnCache,
  subscribeToDtnCacheUpdates,
  subscribeToSilentLedgerUpdates,
} from '../services/gattServerBridge';

interface MeshScreenProps {
  peers: MeshPeer[];
  isDisasterConfirmed?: boolean;
  networkMode?: any;
  onInitiateCall?: (peer: any) => void;
  onInitiateGroupCall?: () => void;
  onBack?: () => void;
}

const maskPhone = (phone?: string) => {
  if (!phone) return 'Private';
  const clean = phone.replace(/\s+/g, '');
  if (clean.length < 5) return '••••••';
  return clean.substring(0, 3) + ' ••••• ••' + clean.substring(clean.length - 2);
};

const getHopBadge = (peer: MeshPeer) => {
  const hops = peer.hopCount || 1;
  const dist = peer.distanceMeters ?? (hops === 1 ? 45 : hops * 200);
  const viaNode = peer.nextHop ? ` via ${peer.nextHop}` : '';
  const distText = dist >= 1000 ? `${(dist / 1000).toFixed(1)}km` : `${dist}m`;
  const isIdle = peer.status === 'IDLE' || peer.status === 'PREVIOUSLY_SEEN';
  const statusSuffix = isIdle ? ' • Idle' : '';

  if (isIdle) {
    return {
      label: `⚪ ${hops <= 1 ? 'Direct' : `${hops} hops`}${viaNode}${statusSuffix}`,
      bg: '#f1f5f9',
      border: '#94a3b8',
      text: '#475569',
    };
  }

  if (hops <= 1) {
    return {
      label: `🟢 Direct`,
      bg: '#ecfdf5',
      border: '#10b981',
      text: '#047857',
    };
  } else if (hops === 2) {
    return {
      label: `🟡 Relayed • 2 hops${viaNode}`,
      bg: '#fefce8',
      border: '#eab308',
      text: '#a16207',
    };
  } else {
    return {
      label: `🔵 Relayed • ${hops} hops${viaNode}`,
      bg: '#eff6ff',
      border: '#3b82f6',
      text: '#1d4ed8',
    };
  }
};

// ─────────────────────────────────────────────
// Modal: BLE Message — show peer list
// ─────────────────────────────────────────────
type Recipient = Pick<MeshPeer,'id'|'name'|'nodeId'>;
const BLEMessageModal: React.FC<{
  visible: boolean;
  peers: MeshPeer[];
  initialPeer?: Recipient | null;
  onClose: () => void;
}> = ({ visible, peers, initialPeer, onClose }) => {
  const [selectedPeer, setSelectedPeer] = useState<Recipient | null>(initialPeer || null);
  const [message, setMessage] = useState('');
  const [sectorCitizens, setSectorCitizens] = useState<NearbyCitizen[]>([]);
  const [radioMode, setRadioMode] = useState<'wifi' | 'ble'>('ble');

  useEffect(() => {
    setSelectedPeer(initialPeer || null);
    setMessage('');
  }, [initialPeer, visible]);

  useEffect(() => {
    fetchNearbyCitizens().then((list) => {
      if (list && list.length > 0) {
        setSectorCitizens(list.filter((c) => !isMockOrFalsePeer(c.id, c.name)));
      }
    });
  }, [visible]);

  const displayPeers: (MeshPeer & { phone?: string })[] = peers.filter((p) => !isMockOrFalsePeer(p.id, p.name));

  const [sending, setSending] = useState(false);
  const handleSend = async () => {
    if (!message.trim() || sending) return;
    const id = selectedPeer?.nodeId || selectedPeer?.id;
    const send = async () => {
      setSending(true);
      try {
        await meshEngine.sendChatMessage('You', message.trim(), id, radioMode === 'ble', messageId=>{
          if(!id)return;
          const off = subscribeToNativeMessageAck(ev => {
            if (ev.ackedMsgId !== messageId || ev.status !== 'DELIVERED' ||
                ev.fromId.toLowerCase() !== id.toLowerCase()) return;
            clearTimeout(timer);
            off();
            Alert.alert('Delivery receipt', id + ' acknowledged the message.');
          });
          const timer = setTimeout(() => {
            off();
            Alert.alert('Delivery unconfirmed', 'No receipt from ' + id + ' in 45 seconds. It may still arrive.');
          },45000);
        });
        if(!id)Alert.alert('Broadcast submitted', 'Delivery is unconfirmed.');
        onClose();
      } catch { Alert.alert('Message could not be submitted'); }
      finally { setSending(false); }
    };
    if (id) await send();
    else Alert.alert('Send to everyone?', 'Every receiving phone can display this message.', [
      {text:'Cancel',style:'cancel'}, {text:'Broadcast',onPress:send}
    ]);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={modalStyles.overlay}>
          <TouchableWithoutFeedback>
            <View style={modalStyles.sheet}>
              {/* Header */}
              <View style={modalStyles.header}>
                <MessageCircle size={18} color="#059669" />
                <Text style={modalStyles.title}>Offline Mesh Message</Text>
                <TouchableOpacity onPress={onClose} style={modalStyles.closeBtn}>
                  <X size={18} color="#64748b" />
                </TouchableOpacity>
              </View>

              {/* Radio Mode Selector Toggle */}
              <View style={modalStyles.modeToggle}>
                <TouchableOpacity
                  style={[modalStyles.modeBtn, radioMode === 'wifi' && modalStyles.modeBtnActiveWifi]}
                  onPress={() => setRadioMode('wifi')}
                  activeOpacity={0.8}
                >
                  <Wifi size={13} color={radioMode === 'wifi' ? '#fff' : '#059669'} />
                  <Text
                    style={[modalStyles.modeBtnText, radioMode === 'wifi' && { color: '#fff', fontWeight: '800' }]}
                  >
                    Auto mesh
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[modalStyles.modeBtn, radioMode === 'ble' && modalStyles.modeBtnActiveBle]}
                  onPress={() => setRadioMode('ble')}
                  activeOpacity={0.8}
                >
                  <Bluetooth size={13} color={radioMode === 'ble' ? '#fff' : '#2563eb'} />
                  <Text
                    style={[modalStyles.modeBtnText, radioMode === 'ble' && { color: '#fff', fontWeight: '800' }]}
                  >
                    Bluetooth BLE
                  </Text>
                </TouchableOpacity>
              </View>

              {/* Informative Radio Banner */}
              {radioMode === 'wifi' ? (
                <View style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  backgroundColor: '#ecfdf5',
                  borderWidth: 1,
                  borderColor: '#a7f3d0',
                  borderRadius: 12,
                  padding: 8,
                  marginBottom: 10,
                  gap: 8,
                }}>
                  <Wifi size={14} color="#059669" />
                  <Text style={{ flex: 1, color: '#065f46', fontSize: 11, fontWeight: '600' }}>
                    <Text style={{ fontWeight: '800' }}>Auto mesh.</Text> Uses available radios. Relays can read message contents.
                  </Text>
                </View>
              ) : (
                <View style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  backgroundColor: '#eff6ff',
                  borderWidth: 1,
                  borderColor: '#bfdbfe',
                  borderRadius: 12,
                  padding: 8,
                  marginBottom: 10,
                  gap: 8,
                }}>
                  <Bluetooth size={14} color="#2563eb" />
                  <Text style={{ flex: 1, color: '#1e40af', fontSize: 11, fontWeight: '600' }}>
                    <Text style={{ fontWeight: '800' }}>BLE only.</Text> Relays can read message contents.
                  </Text>
                </View>
              )}

              <Text style={modalStyles.sectionLabel}>
                {selectedPeer ? 'To ' + (selectedPeer.nodeId || selectedPeer.id) : 'Broadcast to everyone'}
              </Text>

              {/* Peer List */}
              {displayPeers.length === 0 ? (
                <View style={modalStyles.emptyBox}>
                  {radioMode === 'wifi' ? (
                    <Wifi size={24} color="#059669" />
                  ) : (
                    <Bluetooth size={24} color="#2563eb" />
                  )}
                  <Text style={modalStyles.emptyText}>No mesh peers detected nearby.</Text>
                  <Text style={modalStyles.emptySubText}>
                    {radioMode === 'wifi'
                      ? 'No discovered peers. Delivery is unconfirmed.'
                      : 'No discovered peers. Delivery is unconfirmed.'}
                  </Text>
                </View>
              ) : (
                <FlatList
                  data={displayPeers}
                  keyExtractor={(p) => p.id}
                  style={modalStyles.peerList}
                  renderItem={({ item }) => {
                    const hop = getHopBadge(item);
                    return (
                      <TouchableOpacity
                        style={[
                          modalStyles.peerRow,
                          selectedPeer?.id === item.id && modalStyles.peerRowSelected,
                        ]}
                        onPress={() =>
                          setSelectedPeer(selectedPeer?.id === item.id ? null : item)
                        }
                        activeOpacity={0.8}
                      >
                        <View style={[modalStyles.peerAvatar, { backgroundColor: radioMode === 'wifi' ? '#059669' : '#1d4ed8' }]}>
                          {radioMode === 'wifi' ? (
                            <Wifi size={14} color="#fff" />
                          ) : (
                            <Bluetooth size={14} color="#fff" />
                          )}
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={modalStyles.peerName}>{item.name}</Text>
                          <View style={[modalStyles.peerHopBadge, { backgroundColor: hop.bg, borderColor: hop.border }]}>
                            <Text style={[modalStyles.peerHopBadgeText, { color: hop.text }]}>
                              {radioMode === 'wifi' ? '📶 Auto mesh' : '🔵 BLE'} • {hop.label}
                            </Text>
                          </View>
                          <Text style={modalStyles.peerMeta}>
                            {item.signalStrength} dBm • {item.status || 'SAFE'}
                          </Text>
                        </View>
                        {selectedPeer?.id === item.id && (
                          <View style={[modalStyles.selectedBadge, { backgroundColor: radioMode === 'wifi' ? '#059669' : '#1d4ed8' }]}>
                            <Text style={modalStyles.selectedBadgeText}>Selected</Text>
                          </View>
                        )}
                      </TouchableOpacity>
                    );
                  }}
                />
              )}

              {/* Broadcast hint */}
              <TouchableOpacity
                style={[modalStyles.peerRow, !selectedPeer && modalStyles.peerRowSelected]}
                onPress={() => setSelectedPeer(null)}
                activeOpacity={0.8}
              >
                <View style={[modalStyles.peerAvatar, { backgroundColor: radioMode === 'wifi' ? '#059669' : '#1d4ed8' }]}>
                  {radioMode === 'wifi' ? (
                    <Wifi size={14} color="#fff" />
                  ) : (
                    <Radio size={14} color="#fff" />
                  )}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={modalStyles.peerName}>
                    {radioMode === 'wifi' ? '📶 Auto broadcast to ALL' : '🔵 BLE Broadcast to ALL'} ({displayPeers.length})
                  </Text>
                  <Text style={modalStyles.peerMeta}>
                    {radioMode === 'wifi'
                      ? 'Uses available radios'
                      : 'Sends BLE mesh broadcast packet to everyone nearby'}
                  </Text>
                </View>
                {!selectedPeer && (
                  <View style={[modalStyles.selectedBadge, { backgroundColor: radioMode === 'wifi' ? '#059669' : '#1d4ed8' }]}>
                    <Text style={modalStyles.selectedBadgeText}>Default</Text>
                  </View>
                )}
              </TouchableOpacity>

              {/* Message input */}
              <View style={modalStyles.inputRow}>
                <TextInput
                  style={modalStyles.input}
                  placeholder={
                    selectedPeer
                      ? `${radioMode === 'wifi' ? '📶 Wi-Fi' : '🔵 BLE'} to ${selectedPeer.name}...`
                      : `${radioMode === 'wifi' ? '📶 Wi-Fi Broadcast...' : '🔵 BLE Broadcast...'}`
                  }
                  placeholderTextColor="#64748b"
                  value={message}
                  onChangeText={setMessage}
                  multiline
                />
                <TouchableOpacity
                  style={[
                    modalStyles.sendBtn,
                    radioMode === 'wifi' ? { backgroundColor: '#059669' } : { backgroundColor: '#2563eb' },
                    !message.trim() && { opacity: 0.4 },
                  ]}
                  onPress={handleSend}
                  disabled={!message.trim()}
                  activeOpacity={0.8}
                >
                  <Send size={18} color="#fff" />
                </TouchableOpacity>
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
};

// ─────────────────────────────────────────────
// Modal: BLE / Phone Call options
// ─────────────────────────────────────────────
const BLECallModal: React.FC<{
  visible: boolean;
  peers: MeshPeer[];
  isDisasterConfirmed?: boolean;
  bleOnlyEnabled?: boolean;
  onInitiateCall?: (peer: any) => void;
  onInitiateGroupCall?: () => void;
  onClose: () => void;
}> = ({ visible, peers, isDisasterConfirmed = false, bleOnlyEnabled = false, onInitiateCall, onInitiateGroupCall, onClose }) => {
  const [phoneNumber, setPhoneNumber] = useState('');
  const [mode, setMode] = useState<'wifi' | 'ble' | 'phone'>(bleOnlyEnabled ? 'ble' : 'wifi');
  const [callingPeer, setCallingPeer] = useState<MeshPeer | null>(null);
  const [sectorCitizens, setSectorCitizens] = useState<NearbyCitizen[]>([]);

  useEffect(() => {
    if (visible && bleOnlyEnabled) {
      setMode('ble');
    }
  }, [visible, bleOnlyEnabled]);

  useEffect(() => {
    fetchNearbyCitizens().then((list) => {
      if (list && list.length > 0) {
        setSectorCitizens(list.filter((c) => !isMockOrFalsePeer(c.id, c.name)));
      }
    });
  }, [visible]);

  const displayPeers: (MeshPeer & { phone?: string })[] = peers.filter((p) => !isMockOrFalsePeer(p.id, p.name));

  const handleWifiCall = (peer: MeshPeer) => {
    onClose();
    // Single call dispatch path (prevents duplicate call packets!)
    if (onInitiateCall) {
      onInitiateCall(peer);
    } else {
      meshEngine.initiateWifiDirectCall(peer.id, peer.name).catch(() => {});
    }
  };

  const handleBLECall = (peer: MeshPeer) => {
    onClose();
    if (onInitiateCall) onInitiateCall({...peer,bleOnly:true});
    else meshEngine.initiateCall(peer.nodeId||peer.id, peer.name,false,true).catch(() => {});
  };

  const handlePhoneCall = (targetNum?: string, isCitizen: boolean = false) => {
    if (isCitizen && !isDisasterConfirmed) {
      Alert.alert(
        '🔒 Privacy Protected',
        'Citizen direct phone numbers are only unlocked during a confirmed disaster or verified emergency. Use the offline BLE or Wi-Fi Walkie-Talkie to contact this citizen.'
      );
      return;
    }
    const num = (targetNum || phoneNumber).trim();
    if (!num) {
      Alert.alert('Enter number', 'Please enter a phone number to call.');
      return;
    }
    Linking.openURL(`tel:${num}`).catch(() =>
      Alert.alert('Cannot Call', 'Unable to open the dialer.')
    );
    setPhoneNumber('');
    onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={modalStyles.overlay}>
          <TouchableWithoutFeedback>
            <View style={modalStyles.sheet}>
              {/* Header */}
              <View style={modalStyles.header}>
                <PhoneCall size={18} color="#10b981" />
                <Text style={modalStyles.title}>Emergency Voice & Phone Call</Text>
                <TouchableOpacity onPress={onClose} style={modalStyles.closeBtn}>
                  <X size={18} color="#64748b" />
                </TouchableOpacity>
              </View>

              {/* 3-Mode Radio Selector Toggle */}
              <View style={modalStyles.modeToggle}>
                <TouchableOpacity
                  style={[modalStyles.modeBtn, mode === 'wifi' && modalStyles.modeBtnActiveWifi]}
                  onPress={() => setMode('wifi')}
                  activeOpacity={0.8}
                >
                  <Wifi size={12} color={mode === 'wifi' ? '#fff' : '#059669'} />
                  <Text
                    style={[modalStyles.modeBtnText, mode === 'wifi' && { color: '#fff', fontWeight: '800' }]}
                    numberOfLines={1}
                  >
                    Auto
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[modalStyles.modeBtn, mode === 'ble' && modalStyles.modeBtnActiveBle]}
                  onPress={() => setMode('ble')}
                  activeOpacity={0.8}
                >
                  <Bluetooth size={12} color={mode === 'ble' ? '#fff' : '#2563eb'} />
                  <Text
                    style={[modalStyles.modeBtnText, mode === 'ble' && { color: '#fff', fontWeight: '800' }]}
                    numberOfLines={1}
                  >
                    BLE
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[modalStyles.modeBtn, mode === 'phone' && modalStyles.modeBtnActivePhone]}
                  onPress={() => setMode('phone')}
                  activeOpacity={0.8}
                >
                  <Phone size={12} color={mode === 'phone' ? '#fff' : '#64748b'} />
                  <Text
                    style={[modalStyles.modeBtnText, mode === 'phone' && { color: '#fff', fontWeight: '800' }]}
                    numberOfLines={1}
                  >
                    Cellular
                  </Text>
                </TouchableOpacity>
              </View>

              {/* MODE 1: Mesh calling (250m+) */}
              {mode === 'wifi' && (
                <>
                  <View style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    backgroundColor: '#ecfdf5',
                    borderWidth: 1,
                    borderColor: '#a7f3d0',
                    borderRadius: 12,
                    padding: 9,
                    marginBottom: 10,
                    gap: 8,
                  }}>
                    <Wifi size={15} color="#059669" />
                    <Text style={{ flex: 1, color: '#065f46', fontSize: 11, fontWeight: '600', lineHeight: 15 }}>
                      <Text style={{ fontWeight: '800' }}>Auto mesh.</Text> Uses available radios for push to talk. Relays can read the audio.
                    </Text>
                  </View>

                  {/* Group Emergency Call Action */}
                  <TouchableOpacity
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      backgroundColor: '#064e3b',
                      borderWidth: 1.5,
                      borderColor: '#10b981',
                      borderRadius: 14,
                      padding: 12,
                      marginBottom: 12,
                      gap: 12,
                    }}
                    onPress={() => {
                      onClose();
                      // Single group call dispatch path (prevents duplicate ringing!)
                      if (onInitiateGroupCall) {
                        onInitiateGroupCall();
                      } else {
                        meshEngine.initiateWifiDirectCall('GROUP_CALL', 'ALL NEARBY CITIZENS').catch(() => {});
                      }
                    }}
                    activeOpacity={0.8}
                  >
                    <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: '#059669', alignItems: 'center', justifyContent: 'center' }}>
                      <Wifi size={16} color="#ffffff" />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: '#6ee7b7', fontSize: 13, fontWeight: '800' }}>
                        📶 WI-FI CALL ALL NEARBY CITIZENS
                      </Text>
                      <Text style={{ color: '#a7f3d0', fontSize: 11 }}>
                        Emergency broadcast ring to all {displayPeers.length} connected devices
                      </Text>
                    </View>
                    <PhoneCall size={16} color="#34d399" />
                  </TouchableOpacity>

                  <Text style={modalStyles.sectionLabel}>
                    Call a mesh peer
                  </Text>
                  {displayPeers.length === 0 ? (
                    <View style={modalStyles.emptyBox}>
                      <Wifi size={24} color="#059669" />
                      <Text style={modalStyles.emptyText}>No peers discovered.</Text>
                      <Text style={modalStyles.emptySubText}>
                        Keep Wi-Fi ON. Nearby nodes will appear automatically.
                      </Text>
                    </View>
                  ) : (
                    <FlatList
                      data={displayPeers}
                      keyExtractor={(p) => p.id}
                      style={modalStyles.peerList}
                      renderItem={({ item }) => {
                        const hop = getHopBadge(item);
                        return (
                          <TouchableOpacity
                            style={modalStyles.peerRow}
                            onPress={() => handleWifiCall(item)}
                            activeOpacity={0.8}
                          >
                            <View style={[modalStyles.peerAvatar, { backgroundColor: '#059669' }]}>
                              <Wifi size={15} color="#ffffff" />
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={modalStyles.peerName}>{item.name}</Text>
                              <View style={[modalStyles.peerHopBadge, { backgroundColor: '#ecfdf5', borderColor: '#10b981' }]}>
                                <Text style={[modalStyles.peerHopBadgeText, { color: '#047857' }]}>
                                  📶 Auto mesh • {hop.label}
                                </Text>
                              </View>
                              <Text style={modalStyles.peerMeta}>
                                {item.signalStrength} dBm • {item.status || 'SAFE'}
                              </Text>
                            </View>
                            <View style={[modalStyles.callBadge, { backgroundColor: '#059669' }]}>
                              <PhoneCall size={13} color="#ffffff" />
                              <Text style={[modalStyles.callBadgeText, { color: '#ffffff' }]}>Mesh call</Text>
                            </View>
                          </TouchableOpacity>
                        );
                      }}
                    />
                  )}
                </>
              )}

              {/* MODE 2: BLE Low Energy Call */}
              {mode === 'ble' && (
                <>
                  <View style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    backgroundColor: '#eff6ff',
                    borderWidth: 1,
                    borderColor: '#bfdbfe',
                    borderRadius: 12,
                    padding: 9,
                    marginBottom: 10,
                    gap: 8,
                  }}>
                    <Bluetooth size={15} color="#2563eb" />
                    <Text style={{ flex: 1, color: '#1e40af', fontSize: 11, fontWeight: '600', lineHeight: 15 }}>
                      <Text style={{ fontWeight: '800' }}>BLE only.</Text> Relays can read message contents.
                    </Text>
                  </View>

                  {/* Group Emergency Call Action */}
                  <TouchableOpacity
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      backgroundColor: '#1e3a8a',
                      borderWidth: 1.5,
                      borderColor: '#3b82f6',
                      borderRadius: 14,
                      padding: 12,
                      marginBottom: 12,
                      gap: 12,
                    }}
                    onPress={() => {
                      onClose();
                      if (onInitiateGroupCall) onInitiateGroupCall();
                      else meshEngine.initiateGroupCall();
                    }}
                    activeOpacity={0.8}
                  >
                    <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: '#2563eb', alignItems: 'center', justifyContent: 'center' }}>
                      <Radio size={16} color="#ffffff" />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: '#93c5fd', fontSize: 13, fontWeight: '800' }}>
                        🔵 GROUP CALL · ALL MESH RADIOS
                      </Text>
                      <Text style={{ color: '#bfdbfe', fontSize: 11 }}>
                        Emergency broadcast ring to all {displayPeers.length} connected devices
                      </Text>
                    </View>
                    <PhoneCall size={16} color="#60a5fa" />
                  </TouchableOpacity>

                  <Text style={modalStyles.sectionLabel}>
                    Call Single Peer Over BLE:
                  </Text>
                  {displayPeers.length === 0 ? (
                    <View style={modalStyles.emptyBox}>
                      <Bluetooth size={24} color="#475569" />
                      <Text style={modalStyles.emptyText}>No BLE peers in range.</Text>
                      <Text style={modalStyles.emptySubText}>
                        Keep Bluetooth ON on both devices.
                      </Text>
                    </View>
                  ) : (
                    <FlatList
                      data={displayPeers}
                      keyExtractor={(p) => p.id}
                      style={modalStyles.peerList}
                      renderItem={({ item }) => {
                        const hop = getHopBadge(item);
                        return (
                          <TouchableOpacity
                            style={modalStyles.peerRow}
                            onPress={() => handleBLECall(item)}
                            activeOpacity={0.8}
                          >
                            <View style={[modalStyles.peerAvatar, { backgroundColor: '#1d4ed8' }]}>
                              <Bluetooth size={15} color="#ffffff" />
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={modalStyles.peerName}>{item.name}</Text>
                              <View style={[modalStyles.peerHopBadge, { backgroundColor: hop.bg, borderColor: hop.border }]}>
                                <Text style={[modalStyles.peerHopBadgeText, { color: hop.text }]}>{hop.label}</Text>
                              </View>
                              <Text style={modalStyles.peerMeta}>
                                {item.signalStrength} dBm • {item.status || 'SAFE'}
                              </Text>
                            </View>
                            <View style={[modalStyles.callBadge, { backgroundColor: '#2563eb' }]}>
                              <PhoneCall size={13} color="#ffffff" />
                              <Text style={[modalStyles.callBadgeText, { color: '#ffffff' }]}>BLE Call</Text>
                            </View>
                          </TouchableOpacity>
                        );
                      }}
                    />
                  )}
                </>
              )}

              {/* Phone Number Mode */}
              {mode === 'phone' && (
                <ScrollView style={{ maxHeight: 380 }} showsVerticalScrollIndicator={false}>
                  <Text style={modalStyles.sectionLabel}>
                    Enter phone number (uses cellular network):
                  </Text>
                  <View style={modalStyles.inputRow}>
                    <TextInput
                      style={modalStyles.input}
                      placeholder="e.g. +91 98765 43210"
                      placeholderTextColor="#64748b"
                      value={phoneNumber}
                      onChangeText={setPhoneNumber}
                      keyboardType="phone-pad"
                    />
                    <TouchableOpacity
                      style={[
                        modalStyles.sendBtn,
                        { backgroundColor: '#10b981' },
                        !phoneNumber.trim() && { opacity: 0.4 },
                      ]}
                      onPress={() => handlePhoneCall()}
                      disabled={!phoneNumber.trim()}
                      activeOpacity={0.8}
                    >
                      <Phone size={18} color="#fff" />
                    </TouchableOpacity>
                  </View>

                  {/* Sector Citizens Direct Call List */}
                  <Text style={[modalStyles.sectionLabel, { marginTop: 12 }]}>
                    Sector Citizens Direct Phone:
                  </Text>
                  {!isDisasterConfirmed && (
                    <Text style={{ color: '#64748b', fontSize: 11, marginBottom: 8 }}>
                      🔒 Masked for privacy (unlocked automatically during confirmed disaster)
                    </Text>
                  )}
                  {sectorCitizens.map((cit) => (
                    <TouchableOpacity
                      key={cit.id}
                      style={modalStyles.quickDialRow}
                      onPress={() => handlePhoneCall(cit.phone, true)}
                      activeOpacity={0.8}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={modalStyles.quickDialLabel}>{cit.name} ({cit.location_name})</Text>
                        <Text style={[modalStyles.quickDialNumber, !isDisasterConfirmed && { color: '#94a3b8' }]}>
                          {isDisasterConfirmed ? cit.phone : maskPhone(cit.phone)}
                        </Text>
                      </View>
                      <Phone size={16} color={isDisasterConfirmed ? '#10b981' : '#64748b'} />
                    </TouchableOpacity>
                  ))}

                  {/* Quick Dial Emergency Numbers */}
                  <Text style={[modalStyles.sectionLabel, { marginTop: 12 }]}>
                    Emergency Helplines:
                  </Text>
                  {[
                    { label: '🚨 NDRF Disaster Helpline', number: '9711077372' },
                    { label: '🏥 Ambulance', number: '108' },
                    { label: '🚒 Fire & Rescue', number: '101' },
                    { label: '🚓 Police Control Room', number: '100' },
                    { label: '☎️ Uttarakhand Disaster Mgmt', number: '1078' },
                  ].map((item) => (
                    <TouchableOpacity
                      key={item.number}
                      style={modalStyles.quickDialRow}
                      onPress={() => handlePhoneCall(item.number)}
                      activeOpacity={0.8}
                    >
                      <Text style={modalStyles.quickDialLabel}>{item.label}</Text>
                      <Text style={modalStyles.quickDialNumber}>{item.number}</Text>
                      <Phone size={14} color="#10b981" />
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              )}
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
};

// ─────────────────────────────────────────────
// Main MeshScreen
// ─────────────────────────────────────────────
export const MeshScreen: React.FC<MeshScreenProps> = ({
  peers: initialPeers,
  isDisasterConfirmed = false,
  onInitiateCall,
  onInitiateGroupCall,
}) => {
  const [localPeers, setLocalPeers] = useState<MeshPeer[]>(initialPeers || []);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [showMessageModal, setShowMessageModal] = useState(false);
  const [showCallModal, setShowCallModal] = useState(false);
  const [selectedMessagePeer, setSelectedMessagePeer] = useState<Recipient | null>(null);
  const [bleOnlyEnabled, setBleOnlyEnabled] = useState<boolean>(false);
  const insets = useSafeAreaInsets();
  const [dtnStatus, setDtnStatus] = useState<DtnCacheStatus | null>(null);
  const [silentStatus, setSilentStatus] = useState<SilentLedgerStatus | null>(null);
  const [syncingDtn, setSyncingDtn] = useState<boolean>(false);

  useEffect(() => {
    getBleOnlyMode().then(setBleOnlyEnabled).catch(() => {});
    getDtnCacheStatus().then((st) => {
      if (st) {
        setDtnStatus(st);
        setBleOnlyEnabled(Boolean(st.bleOnlyMode));
      }
    }).catch(() => {});
    getSilentLedgerStatus().then((sl) => {
      if (sl) setSilentStatus(sl);
    }).catch(() => {});
    const unsubDtn = subscribeToDtnCacheUpdates((st) => {
      setDtnStatus(st);
      setBleOnlyEnabled(Boolean(st.bleOnlyMode));
    });
    const unsubSilent = subscribeToSilentLedgerUpdates((sl) => {
      setSilentStatus(sl);
    });
    const diagTimer = setInterval(() => {
      getDtnCacheStatus().then((st) => {
        if (st) {
          setDtnStatus(st);
          setBleOnlyEnabled(Boolean(st.bleOnlyMode));
        }
      }).catch(() => {});
      getSilentLedgerStatus().then((sl) => {
        if (sl) setSilentStatus(sl);
      }).catch(() => {});
    }, 4000);
    return () => {
      unsubDtn();
      unsubSilent();
      clearInterval(diagTimer);
    };
  }, []);

  const handleToggleBleOnly = async () => {
    const next = !bleOnlyEnabled;
    setBleOnlyEnabled(next);
    await setBleOnlyMode(next);
    const st = await getDtnCacheStatus();
    if (st) setDtnStatus(st);
  };

  const handleToggleDisasterCache = async () => {
    const next = !(dtnStatus?.manualDisasterMode);
    const st = await setDisasterCacheMode(next, next ? 'MANUAL_DEMO' : '');
    if (st) setDtnStatus(st);
  };

  const handleSyncDtnNow = async () => {
    setSyncingDtn(true);
    try {
      await flushDtnCacheNow();
      setTimeout(async () => {
        const st = await getDtnCacheStatus();
        if (st) setDtnStatus(st);
        setSyncingDtn(false);
      }, 900);
    } catch {
      setSyncingDtn(false);
    }
  };

  const handleClearDtnCache = () => {
    Alert.alert('Remove confirmed copies?', 'Only synced, non-SOS copies on this phone will be removed. Pending reports and the portal are unchanged.',[
      {text:'Keep copies'}, {text:'Remove copies',onPress:async()=>{
        const st=await clearDtnCache();
        if(st)setDtnStatus(st);
      }}]);
  };

  useEffect(() => {
    const unsub = (meshEngine as any).subscribePeers
      ? (meshEngine as any).subscribePeers((newPeers: MeshPeer[]) => {
          setLocalPeers(newPeers.filter((p) => !isMockOrFalsePeer(p.id, p.name)));
        })
      : undefined;

    // Auto-trigger fresh scan on entering screen
    meshEngine.triggerManualScan().catch(() => {});

    return () => {
      if (unsub) unsub();
    };
  }, []);

  const livePeers = localPeers.filter((p) => !isMockOrFalsePeer(p.id, p.name));

  const handleClearPeers = async () => {
    try {
      await meshEngine.clearAllPeers();
      setLocalPeers([]);
      Alert.alert(
        '✅ Mesh Cleaned',
        'All fake, test, ghost, and stale nodes have been completely wiped from memory, AsyncStorage, and native storage.'
      );
    } catch (e: any) {
      console.warn('Clear peers error:', e);
    }
  };

  const handleManualScan = async () => {
    setIsScanning(true);
    try {
      await meshEngine.clearTestPeers();
      const updated = await meshEngine.triggerManualScan();
      setLocalPeers([...updated]);
    } catch (e) {
      console.warn('Manual scan error:', e);
    } finally {
      setTimeout(() => setIsScanning(false), 2500);
    }
  };

  const [checking, setChecking] = useState(false);
  const [showCheck, setShowCheck] = useState(false);
  const [destination, setDestination] = useState('');
  const [ownId, setOwnId] = useState('');
  const [receipt, setReceipt] = useState('');
  const [checks, setChecks] = useState<Array<{time: string; target: string; elapsed: number; message: string}>>([]);
  const attempts = checks.filter(c => c.target === destination.trim());
  const times = attempts.map(c => c.elapsed).filter(t => t >= 0).sort((a,b) => a - b);
  const shareChecks = () => Share.share({
    message: ["NeerNetra BLE checks · IDs shortened · RTT in ms", ...attempts.map(c =>
      [c.time, ownId.slice(-8), c.target.slice(-8), c.elapsed < 0 ? 'unconfirmed' : c.elapsed,
       c.message.replace(/\n/g, ' / ')].join(' | '))].join('\n')
  }).catch(() => Alert.alert('Could not share results'));
  useEffect(() => { getLocalNodeId().then(setOwnId).catch(() => {}); }, []);
  const runCheck = async () => {
    if (checking || !destination.trim()) return;
    setChecking(true);
    setReceipt('');
    try {
      const result = await checkBleRoute(destination);
      setReceipt(result.message);
      setChecks(old => [...old.slice(-199), {time: new Date().toISOString(), target: destination.trim(), ...result}]);
    } catch {
      setReceipt('Could not start the BLE check.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <ScrollView
        contentContainerStyle={styles.container}
        showsVerticalScrollIndicator={false}
      >
        {/* Radio Mode Status Banner */}
        <TouchableOpacity style={styles.radioBanner} onPress={() => setShowCheck(!showCheck)} activeOpacity={0.8}>
          <View style={styles.radioBannerLeft}>
            <View style={styles.radioIconsRow}>
              <Bluetooth size={14} color="#3b82f6" />
              {!bleOnlyEnabled && <Wifi size={14} color="#10b981" />}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.radioBannerTitle} numberOfLines={1}>
                {bleOnlyEnabled ? 'BLE-Only Multi-Hop' : 'Dual-Radio Mesh'}
              </Text>
              <Text style={styles.radioBannerSub} numberOfLines={2}>
                {bleOnlyEnabled
                  ? `BLE mesh • 32-hop route check${dtnStatus?.leCodedPhySupported ? ' • LE Coded PHY' : ''}`
                  : 'BLE and available Wi-Fi links'}
              </Text>
            </View>
          </View>
          <View style={[styles.radioBannerBadge, bleOnlyEnabled && { backgroundColor: '#1d4ed8', borderColor: '#1d4ed8' }]}>
            <Text style={[styles.radioBannerBadgeText, bleOnlyEnabled && { color: '#FFFFFF' }]}>
              {showCheck ? 'Close' : 'Dial / test'}
            </Text>
          </View>
        </TouchableOpacity>

        {showCheck && (
          <View style={styles.dtnCard}>
            <Text style={styles.dtnTitle}>BLE route check</Text>
            <Text selectable style={styles.dtnMetaText}>This phone · {ownId || 'ID unavailable'}</Text>
            <Text style={styles.dtnSubMetaText}>Use the updated app on every relay. This test sends no alert or location. Paths show node ID endings.</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              {livePeers.map(peer => (
                <TouchableOpacity key={peer.id} disabled={checking}
                  style={[styles.dtnToggleBtn, {marginRight: 6, flex: 0}]}
                  onPress={() => { setDestination(peer.nodeId || peer.id); setReceipt(''); }}>
                  <Text style={styles.dtnToggleText}>{peer.name} · {peer.id.slice(-6)}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            <TextInput accessibilityLabel="Destination node ID" placeholder="Enter destination node ID"
              autoCapitalize="none" autoCorrect={false} editable={!checking} value={destination}
              onChangeText={v => { setDestination(v); setReceipt(''); }}
              style={{ padding: 10, borderRadius: 8, backgroundColor: '#F1F5F9', color: '#0F172A' }} />
            <TouchableOpacity disabled={checking || !destination.trim()} onPress={runCheck}
              style={[styles.dtnToggleBtn, styles.dtnToggleBtnBlue, {flex: 0, opacity: destination.trim() ? 1 : 0.5}]}>
              <Text style={[styles.dtnToggleText, {color: '#fff'}]}>{checking ? 'Waiting for reply…' : 'Check round trip'}</Text>
            </TouchableOpacity>
            <View style={{flexDirection:'row',gap:20,paddingVertical:10}}>
              {['Call','Message'].map(label=><TouchableOpacity key={label} disabled={checking} onPress={()=>{
                const id=destination.trim();
                if (!validNode(id,ownId)) return Alert.alert('Enter another phone’s node ID');
                const peer={id,name:livePeers.find(p=>(p.nodeId||p.id)===id)?.name||id};
                if (label==='Call') onInitiateCall?.({...peer,bleOnly:true});
                else { setSelectedMessagePeer(peer); setShowMessageModal(true); }
              }}><Text style={styles.dtnToggleText}>{label} this ID</Text></TouchableOpacity>)}
            </View>
            <Text style={styles.dtnSubMetaText}>Dial by ID uses BLE and push to talk. Relays can read content.</Text>
            <RelayGuide me={ownId} peers={livePeers}/>
            {!!receipt && <Text selectable style={styles.dtnMetaText}>{receipt}</Text>}
            {attempts.length > 0 && (
              <View style={{gap: 8}}>
                <Text style={styles.dtnMetaText}>
                  {times.length}/{attempts.length} replies{times.length > 0
                    ? ' · p95 ' + times[Math.ceil(times.length * 0.95) - 1] + ' ms' : ''}
                </Text>
                <Text style={styles.dtnSubMetaText}>This destination · last 200 checks across all phones in this session. Share before leaving.</Text>
                <View style={{flexDirection: 'row', gap: 16}}>
                  <TouchableOpacity onPress={shareChecks}><Text style={styles.dtnToggleText}>Share results</Text></TouchableOpacity>
                  <TouchableOpacity disabled={checking} onPress={() => {
                    setChecks(old => old.filter(c => c.target !== destination.trim()));
                    setReceipt('');
                  }}><Text style={styles.dtnToggleText}>New run</Text></TouchableOpacity>
                </View>
              </View>
            )}
          </View>
        )}

        {/* Offline Mesh Cache — Clean Minimal Status Card */}
        {(() => {
          const st = dtnStatus?.state || 'NORMAL_OFF';
          const isActive = st === 'ACTIVE_EMERGENCY_CACHE';
          const isUploading = st === 'UPLOADING_FLUSH';
          const isSynced = st === 'DRAINED_COOLDOWN' || ((dtnStatus?.cachedCount ?? 0) > 0 && (dtnStatus?.pendingCount ?? 0) === 0);
          const pillLabel = isUploading ? 'Syncing' : isActive ? 'Active' : isSynced ? 'Synced' : 'Standby';
          const pillBg = isUploading ? '#EFF6FF' : isActive ? '#FEF2F2' : isSynced ? '#ECFDF5' : '#F8FAFC';
          const pillBorder = isUploading ? '#BFDBFE' : isActive ? '#FECACA' : isSynced ? '#A7F3D0' : '#E2E8F0';
          const pillText = isUploading ? '#1D4ED8' : isActive ? '#B91C1C' : isSynced ? '#047857' : '#64748B';
          const totalLinks = (dtnStatus?.connectedCentrals ?? 0) + (dtnStatus?.readyPeripherals ?? 0);

          return (
            <View style={styles.dtnCard}>
              <View style={styles.dtnHeaderRow}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 }}>
                  <Database size={14} color={isActive ? '#DC2626' : '#0F766E'} />
                  <Text style={styles.dtnTitle}>Offline Mesh Cache</Text>
                </View>
                <View style={[styles.dtnStatePill, { backgroundColor: pillBg, borderColor: pillBorder }]}>
                  <Text style={[styles.dtnStateText, { color: pillText }]}>{pillLabel}</Text>
                </View>
              </View>

              {!!dtnStatus?.lastUploadError && (
                <View style={{ backgroundColor: '#FEF3C7', borderColor: '#FCD34D', borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 5 }}>
                  <Text style={{ color: '#92400E', fontSize: 11, fontWeight: '700' }} numberOfLines={2}>
                    {dtnStatus.lastUploadError.includes('HTTP 503')
                      ? 'Portal busy (HTTP 503) — saved safely, retrying automatically'
                      : dtnStatus.lastUploadError}
                  </Text>
                </View>
              )}
              {dtnStatus?.diskSaved&&dtnStatus.pendingCount>0&&<Text style={styles.dtnSubMetaText}>Stored on this phone. A relay report still needs a portal receipt.</Text>}
              <View style={styles.dtnSummaryRow}>
                <Text style={styles.dtnMetaText}>
                  {dtnStatus?.cachedCount ?? 0} cached · {dtnStatus?.pendingCount ?? 0} pending
                  {totalLinks > 0 ? ` · ${totalLinks} ${totalLinks === 1 ? 'link' : 'links'}` : ''}
                </Text>
                {Boolean(dtnStatus?.lastUploadAtMs && dtnStatus.lastUploadAtMs > 0) && (
                  <Text style={styles.dtnSubMetaText}>
                    {new Date(dtnStatus!.lastUploadAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </Text>
                )}
              </View>

              {Boolean(silentStatus?.entries && silentStatus.entries.some((s) => s.cause === 'SILENT_CLUSTER' || s.cause === 'SUSPECT_SILENT')) && (
                <View style={[styles.dtnListBox, { marginBottom: 6, borderColor: '#FCA5A5', backgroundColor: '#FEF2F2' }]}>
                  {silentStatus!.entries
                    .filter((s) => s.cause === 'SILENT_CLUSTER' || s.cause === 'SUSPECT_SILENT')
                    .slice(0, 4)
                    .map((s) => (
                      <View key={s.victimId} style={styles.dtnListRow}>
                        <View
                          style={[
                            styles.dtnEntryDot,
                            { backgroundColor: s.cause === 'SILENT_CLUSTER' ? '#DC2626' : '#D97706' },
                          ]}
                        />
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.dtnListName, { color: '#7F1D1D' }]} numberOfLines={1}>
                            {s.victimName}
                          </Text>
                          <Text style={styles.dtnListSub} numberOfLines={1}>
                            {s.lat !== 0 || s.lng !== 0 ? `${s.lat.toFixed(4)}, ${s.lng.toFixed(4)}` : 'No GPS'} · {s.lastBat}%
                            {s.shockCorroborated ? ' · Shock' : ''}
                          </Text>
                        </View>
                        <View
                          style={[
                            styles.dtnAckBadge,
                            s.cause === 'SILENT_CLUSTER'
                              ? { backgroundColor: '#FEE2E2', borderColor: '#FCA5A5' }
                              : { backgroundColor: '#FEF3C7', borderColor: '#FCD34D' },
                          ]}
                        >
                          <Text
                            style={[
                              styles.dtnAckBadgeText,
                              { color: s.cause === 'SILENT_CLUSTER' ? '#B91C1C' : '#92400E' },
                            ]}
                          >
                            {s.cause === 'SILENT_CLUSTER' ? 'Silent Cluster' : 'Silent'}
                          </Text>
                        </View>
                      </View>
                    ))}
                </View>
              )}

              {Boolean(dtnStatus?.entries && dtnStatus.entries.length > 0) && (
                <View style={styles.dtnListBox}>
                  {dtnStatus!.entries.slice(0, 6).map((ent, idx, arr) => {
                    const coordLabel =
                      Math.abs(ent.la) > 0.001 || Math.abs(ent.ln) > 0.001
                        ? `${ent.la.toFixed(4)}, ${ent.ln.toFixed(4)}`
                        : ent.grid
                        ? `~${ent.grid}`
                        : 'Sealed';
                    const sigLabel =
                      ent.sigStatus === 'VERIFIED'
                        ? 'Verified'
                        : ent.sigStatus === 'SEALED' || ent.sealed
                        ? 'Sealed'
                        : 'Legacy';
                    return (
                    <View
                      key={ent.id}
                      style={[
                        styles.dtnListRow,
                        idx === arr.length - 1 && { borderBottomWidth: 0, paddingBottom: 1 },
                      ]}
                    >
                      <View
                        style={[
                          styles.dtnEntryDot,
                          { backgroundColor: ent.st === 'SOS' ? '#DC2626' : '#0D9488' },
                        ]}
                      />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.dtnListName} numberOfLines={1}>
                          {ent.nm || `Citizen [${ent.id.slice(-4)}]`}
                        </Text>
                        <Text style={styles.dtnListSub} numberOfLines={1}>
                          {coordLabel} · {ent.hop}h · {ent.bat}%
                        </Text>
                        <Text style={[styles.dtnListSub, { color: sigLabel === 'Verified' ? '#047857' : '#64748B', fontWeight: '600' }]}>
                          {sigLabel}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.dtnAckBadge,
                          ent.ack
                            ? { backgroundColor: '#ECFDF5', borderColor: '#A7F3D0' }
                            : { backgroundColor: '#FEF3C7', borderColor: '#FDE68A' },
                        ]}
                      >
                        <Text
                          style={[
                            styles.dtnAckBadgeText,
                            { color: ent.ack ? '#047857' : '#92400E' },
                          ]}
                        >
                          {ent.ack ? 'Portal receipt' : ent.relayReported ? 'Relay reports sync' : 'Pending'}
                        </Text>
                      </View>
                    </View>
                    );
                  })}
                  {dtnStatus!.entries.length > 6 && (
                    <Text style={[styles.dtnListSub, { textAlign: 'center', paddingTop: 4 }]}>
                      +{dtnStatus!.entries.length - 6} more
                    </Text>
                  )}
                </View>
              )}

              <View style={styles.dtnControlsRow}>
                <TouchableOpacity
                  style={[styles.dtnToggleBtn, bleOnlyEnabled && styles.dtnToggleBtnBlue]}
                  onPress={handleToggleBleOnly}
                  activeOpacity={0.8}
                >
                  <Bluetooth size={12} color={bleOnlyEnabled ? '#fff' : '#1E293B'} />
                  <Text style={[styles.dtnToggleText, bleOnlyEnabled && { color: '#fff' }]}>
                    BLE Only
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[
                    styles.dtnToggleBtn,
                    dtnStatus?.manualDisasterMode && { backgroundColor: '#DC2626', borderColor: '#DC2626' },
                  ]}
                  onPress={handleToggleDisasterCache}
                  activeOpacity={0.8}
                >
                  <Database size={12} color={dtnStatus?.manualDisasterMode ? '#fff' : '#1E293B'} />
                  <Text style={[styles.dtnToggleText, dtnStatus?.manualDisasterMode && { color: '#fff' }]}>
                    {dtnStatus?.manualDisasterMode ? 'Cache ON' : 'Cache'}
                  </Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.dtnSyncBtn}
                  onPress={handleSyncDtnNow}
                  disabled={syncingDtn}
                  activeOpacity={0.8}
                >
                  <RefreshCw size={12} color="#0F766E" />
                  <Text style={styles.dtnSyncText}>{syncingDtn ? '...' : 'Sync'}</Text>
                </TouchableOpacity>

                {(dtnStatus?.cachedCount ?? 0) > 0 && (
                  <TouchableOpacity
                    style={styles.dtnClearBtn}
                    onPress={handleClearDtnCache}
                    activeOpacity={0.8}
                  >
                    <Trash2 size={12} color="#64748B" />
                  </TouchableOpacity>
                )}
              </View>
            </View>
          );
        })()}

        {/* Clean Neutral Action Row with Explicit Group Call */}
        <View style={styles.actionRow}>
          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: '#dc2626' }]}
            onPress={() => {
              if (onInitiateGroupCall) onInitiateGroupCall();
              else meshEngine.initiateGroupCall();
            }}
            activeOpacity={0.84}
          >
            <Radio size={16} color="#ffffff" strokeWidth={2.2} />
            <Text style={[styles.actionText, { color: '#ffffff', fontWeight: '800' }]}>🚨 Group Call</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.actionBtn, styles.actionBtnPrimary]}
            onPress={() => setShowCallModal(true)}
            activeOpacity={0.84}
          >
            <PhoneCall size={16} color="#ffffff" strokeWidth={2.2} />
            <Text style={[styles.actionText, { color: '#ffffff' }]}>1-to-1 Call</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={() => {
              setSelectedMessagePeer(null);
              setShowMessageModal(true);
            }}
            activeOpacity={0.84}
          >
            <MessageCircle size={16} color="#1C1F24" strokeWidth={2} />
            <Text style={styles.actionText}>Message</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.actionBtn}
            onPress={handleManualScan}
            activeOpacity={0.84}
          >
            <Activity size={16} color={isScanning ? "#10b981" : "#1C1F24"} strokeWidth={2} />
            <Text style={styles.actionText}>{isScanning ? "Scanning..." : "Scan Peers"}</Text>
          </TouchableOpacity>
        </View>

        <BluetoothWalkieTalkie
          peers={livePeers}
          onCallPeer={(peer) => {
            if (onInitiateCall) onInitiateCall(peer);
            else {
              meshEngine.initiateCall(peer.id, peer.name).catch(() => {});
            }
          }}
          onGroupEmergencyCall={() => {
            if (onInitiateGroupCall) onInitiateGroupCall();
            else {
              meshEngine.initiateGroupCall().catch(() => {});
            }
          }}
          onOpenChatWithPeer={(peer) => {
            setSelectedMessagePeer(peer);
            setShowMessageModal(true);
          }}
        />
        <NearbyVictimsHelpCard
          isDisasterConfirmed={isDisasterConfirmed}
          onCallVictim={(peer) => {
            if (onInitiateCall) onInitiateCall(peer);
            else {
              meshEngine.initiateCall(peer.id, peer.name).catch(() => {});
            }
          }}
          onMessageVictim={(peer) => {
            setSelectedMessagePeer(peer);
            setShowMessageModal(true);
          }}
        />

        {/* Mesh Management / Clear Peer Cache */}
        <View style={styles.meshManageRow}>
          <Text style={styles.meshManageText}>
            {livePeers.length === 0
              ? 'No peers discovered'
              : `${livePeers.length} known mesh devices`}
          </Text>
          <TouchableOpacity
            style={styles.clearPeersBtn}
            onPress={handleClearPeers}
            activeOpacity={0.7}
          >
            <Trash2 size={12} color="#dc2626" />
            <Text style={styles.clearPeersBtnText}>Clear Peers</Text>
          </TouchableOpacity>
        </View>


        <View style={{ height: Math.max(insets.bottom, 24) + 28 }} />
      </ScrollView>

      {/* Modals */}
      <BLEMessageModal
        visible={showMessageModal}
        peers={livePeers}
        initialPeer={selectedMessagePeer}
        onClose={() => {
          setShowMessageModal(false);
          setSelectedMessagePeer(null);
        }}
      />
      <BLECallModal
        visible={showCallModal}
        peers={livePeers}
        isDisasterConfirmed={isDisasterConfirmed}
        bleOnlyEnabled={bleOnlyEnabled}
        onInitiateCall={onInitiateCall}
        onInitiateGroupCall={onInitiateGroupCall}
        onClose={() => setShowCallModal(false)}
      />
    </>
  );
};

// ─────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────
const styles = StyleSheet.create({
  container: {
    paddingBottom: 40,
    backgroundColor: '#F8F9F5',
  },
  radioBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: '#FFFFFF',
    marginHorizontal: 16,
    marginTop: 12,
    marginBottom: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 2,
    elevation: 1,
  },
  radioBannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  radioIconsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#F1F5F9',
    padding: 6,
    borderRadius: 10,
    flexShrink: 0,
  },
  radioBannerTitle: {
    fontSize: 12,
    fontWeight: '800',
    color: '#0F172A',
  },
  radioBannerSub: {
    fontSize: 10,
    fontWeight: '500',
    color: '#64748B',
    marginTop: 1,
  },
  radioBannerBadge: {
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#10B981',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    flexShrink: 0,
  },
  radioBannerBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#047857',
  },
  dtnCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    marginHorizontal: 16,
    marginTop: 6,
    marginBottom: 4,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#0F172A',
    shadowOpacity: 0.04,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  dtnHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  dtnSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  dtnTitle: {
    color: '#0F172A',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  dtnStatePill: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  dtnStateText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  dtnMetaText: {
    color: '#475569',
    fontSize: 11,
    fontWeight: '500',
  },
  dtnSubMetaText: {
    color: '#047857',
    fontSize: 10,
    fontWeight: '600',
  },
  dtnControlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 10,
  },
  dtnToggleBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  dtnToggleBtnBlue: {
    backgroundColor: '#1D4ED8',
    borderColor: '#1D4ED8',
  },
  dtnToggleBtnRed: {
    backgroundColor: '#DC2626',
    borderColor: '#DC2626',
  },
  dtnToggleText: {
    color: '#1E293B',
    fontSize: 11,
    fontWeight: '600',
  },
  dtnSyncBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: '#F0FDFA',
    borderWidth: 1,
    borderColor: '#99F6E4',
  },
  dtnSyncText: {
    color: '#0F766E',
    fontSize: 11,
    fontWeight: '700',
  },
  dtnListBox: {
    marginTop: 6,
    marginBottom: 2,
    backgroundColor: '#F8FAFC',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  dtnListRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
    borderBottomWidth: 0.5,
    borderBottomColor: '#E2E8F0',
  },
  dtnEntryDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  dtnListName: {
    fontSize: 11,
    fontWeight: '700',
    color: '#0F172A',
  },
  dtnListSub: {
    fontSize: 10,
    fontWeight: '400',
    color: '#64748B',
    marginTop: 1,
  },
  dtnAckBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: 999,
    borderWidth: 1,
  },
  dtnAckBadgeText: {
    fontSize: 9,
    fontWeight: '700',
  },
  dtnSimBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: '#0F172A',
  },
  dtnSimText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  dtnClearBtn: {
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  meshManageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginHorizontal: 16,
    marginVertical: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: '#F8FAF6',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  meshManageText: {
    fontSize: 11,
    color: '#64748B',
    fontWeight: '600',
  },
  clearPeersBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: '#FEE2E2',
  },
  clearPeersBtnText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#DC2626',
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 6,
    rowGap: 8,
    columnGap: 8,
  },
  actionBtn: {
    width: '48.5%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderRadius: 16,
    gap: 6,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E8EBE2',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 2,
    elevation: 1,
  },
  actionBtnPrimary: {
    backgroundColor: '#1E2124',
    borderColor: '#1E2124',
  },
  actionText: {
    fontWeight: '800',
    fontSize: 12,
    color: '#1C1F24',
  },
  bottomPadding: {
    height: 40,
  },
});

const modalStyles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(28, 31, 36, 0.55)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#F8F9F5',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 36,
    maxHeight: '85%',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 16,
  },
  title: {
    flex: 1,
    color: '#1C1F24',
    fontSize: 17,
    fontWeight: '800',
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E8EBE2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionLabel: {
    color: '#5A6570',
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    marginBottom: 8,
    letterSpacing: 0.5,
  },
  peerList: {
    maxHeight: 220,
    marginBottom: 8,
  },
  peerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 12,
    marginBottom: 8,
    gap: 10,
    borderWidth: 1,
    borderColor: '#E8EBE2',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.04,
    shadowRadius: 3,
    elevation: 1,
  },
  peerRowSelected: {
    borderColor: '#0284c7',
    backgroundColor: '#F0F9FF',
  },
  peerAvatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#059669',
    alignItems: 'center',
    justifyContent: 'center',
  },
  peerInitial: {
    color: '#fff',
    fontWeight: '900',
    fontSize: 14,
  },
  peerName: {
    color: '#1C1F24',
    fontWeight: '800',
    fontSize: 13,
  },
  peerMeta: {
    color: '#707A84',
    fontSize: 11,
    marginTop: 2,
  },
  peerHopBadge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    marginVertical: 2,
  },
  peerHopBadgeText: {
    fontSize: 9,
    fontWeight: '800',
  },
  selectedBadge: {
    backgroundColor: '#1E2124',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
  },
  selectedBadgeText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '700',
  },
  callBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#D8E6D5',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  callBadgeText: {
    color: '#2A402D',
    fontSize: 11,
    fontWeight: '800',
  },
  emptyBox: {
    alignItems: 'center',
    paddingVertical: 24,
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  emptyText: {
    color: '#1C1F24',
    fontSize: 13,
    fontWeight: '800',
  },
  emptySubText: {
    color: '#707A84',
    fontSize: 11,
    textAlign: 'center',
    paddingHorizontal: 16,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 8,
  },
  input: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    color: '#1C1F24',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  sendBtn: {
    backgroundColor: '#1E2124',
    borderRadius: 14,
    padding: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeToggle: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  modeBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 10,
    paddingHorizontal: 6,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#E8EBE2',
  },
  modeBtnActive: {
    backgroundColor: '#059669',
    borderColor: '#059669',
  },
  modeBtnActiveWifi: {
    backgroundColor: '#059669',
    borderColor: '#059669',
  },
  modeBtnActiveBle: {
    backgroundColor: '#2563eb',
    borderColor: '#2563eb',
  },
  modeBtnActivePhone: {
    backgroundColor: '#475569',
    borderColor: '#475569',
  },
  modeBtnText: {
    color: '#5A6570',
    fontSize: 11,
    fontWeight: '700',
  },
  quickDialRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    marginBottom: 6,
    borderWidth: 1,
    borderColor: '#E8EBE2',
    gap: 8,
  },
  quickDialLabel: {
    flex: 1,
    color: '#1C1F24',
    fontSize: 13,
    fontWeight: '700',
  },
  quickDialNumber: {
    color: '#059669',
    fontWeight: '800',
    fontSize: 14,
    marginRight: 8,
  },
});
