import React, {useState, useEffect} from 'react';
import {Text, View, Pressable, StyleSheet} from 'react-native';
import {Phone, MessageSquare} from 'lucide-react-native';
import type {MeshPeer} from '../types';
import {meshEngine} from '../services/bluetoothMesh';
import {friendlyName} from '../services/friendlyName';

interface BluetoothWalkieTalkieProps {
  peers?: MeshPeer[];
  onCallPeer?: (peer: MeshPeer) => void;
  onOpenChatWithPeer?: (peer: MeshPeer) => void;
  onGroupEmergencyCall?: () => void;
}

export function BluetoothWalkieTalkie({peers = [], onCallPeer, onOpenChatWithPeer}: BluetoothWalkieTalkieProps) {
  const [messages, setMessages] = useState(() => meshEngine.getMeshChatMessages());
  const [all, setAll] = useState(false);
  useEffect(() => meshEngine.subscribeMessages(() => setMessages(meshEngine.getMeshChatMessages())), []);

  return (
    <View style={s.card}>
      <Text style={s.title}>People Nearby · {peers.length}</Text>
      {peers.length === 0 && <Text style={s.muted}>No phones nearby yet</Text>}
      {peers.map((p) => {
        const name = friendlyName(p.name, 'Nearby phone');
        const isIdle = p.status === 'IDLE' || p.status === 'PREVIOUSLY_SEEN';
        const hops = p.hopCount || 1;
        const statusText = isIdle ? 'Offline' : hops <= 1 ? 'Close by' : `${hops} phones away`;
        return (
          <View key={p.id} style={s.row}>
            <View style={{flex: 1, minWidth: 0}}>
              <Text style={s.name} numberOfLines={1}>{name}</Text>
              <Text style={[s.muted, isIdle && {color: '#94a3b8'}]}>{statusText}</Text>
            </View>
            <Pressable onPress={() => onCallPeer?.({...p, name})} style={s.pill}>
              <Phone size={15} color="#fff" />
              <Text style={s.pillText}>Call</Text>
            </Pressable>
            <Pressable onPress={() => onOpenChatWithPeer?.({...p, name})} style={s.pillOutline}>
              <MessageSquare size={15} color="#0f172a" />
              <Text style={s.pillOutlineText}>Chat</Text>
            </Pressable>
          </View>
        );
      })}

      <Text style={[s.title, {marginTop: 10}]}>Messages</Text>
      {!messages.length && <Text style={s.muted}>No messages yet</Text>}
      {messages.slice(all ? 0 : -6).reverse().map((msg) => {
        const fromMe = msg.senderName === 'You';
        const senderLabel = fromMe ? 'You' : friendlyName(msg.senderName, 'Nearby phone');
        return (
          <View key={msg.id} style={[s.bubble, fromMe && s.bubbleMine]}>
            <Text style={[s.muted, fromMe && {color: '#cbd5e1'}]}>{senderLabel} · {msg.timestamp}</Text>
            <Text selectable style={[s.msgText, fromMe && {color: '#fff'}]}>{msg.text}</Text>
            {!fromMe && (
              <Pressable
                hitSlop={8}
                onPress={() =>
                  onOpenChatWithPeer?.(
                    peers.find((p) => (p.nodeId || p.id) === msg.senderId) || {
                      id: msg.senderId,
                      name: senderLabel,
                      signalStrength: 0,
                      relayedPacketsCount: 0,
                    }
                  )
                }
              >
                <Text style={s.reply}>Reply</Text>
              </Pressable>
            )}
          </View>
        );
      })}
      {messages.length > 6 && (
        <Pressable onPress={() => setAll(!all)} hitSlop={8}>
          <Text style={s.reply}>{all ? 'Show recent' : 'Show all'}</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    backgroundColor: '#fff',
    borderRadius: 22,
    padding: 16,
    gap: 10,
    marginVertical: 10,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  title: {color: '#0f172a', fontSize: 17, fontWeight: '800'},
  name: {color: '#0f172a', fontSize: 16, fontWeight: '700'},
  muted: {fontSize: 13, color: '#64748b', fontWeight: '500', marginTop: 1},
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: '#f1f5f9',
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#059669',
    minHeight: 42,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  pillText: {color: '#fff', fontSize: 13.5, fontWeight: '700'},
  pillOutline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#f1f5f9',
    minHeight: 42,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  pillOutlineText: {color: '#0f172a', fontSize: 13.5, fontWeight: '700'},
  bubble: {borderRadius: 14, padding: 12, gap: 4, backgroundColor: '#f1f5f9'},
  bubbleMine: {backgroundColor: '#0f172a'},
  msgText: {color: '#0f172a', fontSize: 15, lineHeight: 21},
  reply: {fontWeight: '700', color: '#0f766e', fontSize: 13.5, paddingTop: 4},
});
