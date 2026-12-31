import React, {useState, useEffect} from 'react';
import {Text, View, Pressable, StyleSheet} from 'react-native';
import type {MeshPeer} from '../types';
import {meshEngine} from '../services/bluetoothMesh';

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
      <Text style={s.title}>Nearby · {peers.length}</Text>
      {peers.length === 0 && <Text style={s.muted}>No devices found yet</Text>}
      {peers.map((p) => {
        const id = p.nodeId || p.id;
        const statusText = p.status === 'IDLE' || p.status === 'PREVIOUSLY_SEEN' ? 'Offline' : p.hopCount ? `${p.hopCount} hop` : 'Nearby';
        return (
          <View key={p.id} style={s.row}>
            <View style={{flex: 1}}>
              <Text style={s.name} numberOfLines={1}>{p.name}</Text>
              <Text style={s.muted}>{statusText}</Text>
            </View>
            <Pressable onPress={() => onCallPeer?.(p)} style={s.pill}>
              <Text style={s.pillText}>Call</Text>
            </Pressable>
            <Pressable onPress={() => onOpenChatWithPeer?.(p)} style={s.pillOutline}>
              <Text style={s.pillOutlineText}>Chat</Text>
            </Pressable>
          </View>
        );
      })}
      <Text style={[s.title, {marginTop: 6}]}>Messages</Text>
      {!messages.length && <Text style={s.muted}>No messages</Text>}
      {messages.slice(all ? 0 : -6).reverse().map((msg) => (
        <View key={msg.id} style={s.bubble}>
          <Text style={s.muted}>{msg.senderName} · {msg.timestamp}</Text>
          <Text selectable style={s.msgText}>{msg.text}</Text>
          {msg.senderName !== 'You' && (
            <Pressable
              onPress={() =>
                onOpenChatWithPeer?.(
                  peers.find((p) => (p.nodeId || p.id) === msg.senderId) || {
                    id: msg.senderId,
                    name: msg.senderName,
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
      ))}
      {messages.length > 6 && (
        <Pressable onPress={() => setAll(!all)}>
          <Text style={s.reply}>{all ? 'Show recent' : 'Show all'}</Text>
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: {backgroundColor: '#fff', borderRadius: 16, padding: 14, gap: 8, marginVertical: 10, borderWidth: 1, borderColor: '#e2e8f0'},
  title: {color: '#0f172a', fontSize: 15, fontWeight: '800'},
  name: {color: '#0f172a', fontSize: 14, fontWeight: '700'},
  muted: {fontSize: 12, color: '#64748b'},
  row: {flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, borderBottomWidth: 1, borderColor: '#f1f5f9'},
  pill: {backgroundColor: '#0f172a', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999},
  pillText: {color: '#fff', fontSize: 12, fontWeight: '700'},
  pillOutline: {backgroundColor: '#f1f5f9', paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999},
  pillOutlineText: {color: '#0f172a', fontSize: 12, fontWeight: '700'},
  bubble: {borderRadius: 10, padding: 10, gap: 3, backgroundColor: '#f1f5f9'},
  msgText: {color: '#0f172a', fontSize: 14},
  reply: {fontWeight: '700', color: '#0f766e', fontSize: 12, paddingTop: 2},
});
