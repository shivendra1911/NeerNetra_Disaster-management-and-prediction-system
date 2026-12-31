import React, {useState, useEffect} from 'react';
import {Text, TextInput, View, Pressable, ScrollView, StyleSheet} from 'react-native';
import {checkBleRoute} from '../services/gattServerBridge';
import type {MeshPeer} from '../types';

export function validNode(id: string, me: string) {
  return !!me && /^[a-z0-9_-]{1,64}$/i.test(id) && id.toLowerCase() !== me.toLowerCase()
    && !/^(broadcast|group_call|me|self)$/i.test(id);
}

export function RelayGuide({me, peers}: {me: string; peers: MeshPeer[]}) {
  const [ends, setEnds] = useState(['', '']);
  const [running, setRunning] = useState('');
  const [hint, setHint] = useState('');
  const [runs, setRuns] = useState<{a: number; b: number; at: number}[]>([]);
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => tick(Date.now()), 2000);
    return () => clearInterval(t);
  }, []);
  const change = (i: number, id: string) => {
    setEnds(ends.map((v, j) => (i === j ? id.trim() : v)));
    setRuns([]);
    setHint('');
  };
  const test = async () => {
    if (running) return;
    if (!ends.every((id) => validNode(id, me)) || ends[0].toLowerCase() === ends[1].toLowerCase()) {
      setHint('Pick two different devices');
      return;
    }
    setHint('');
    try {
      const at = Date.now();
      setRunning('Testing A…');
      const a = await checkBleRoute(ends[0]);
      setRunning('Testing B…');
      const b = await checkBleRoute(ends[1]);
      tick(Date.now());
      setRuns((old) => [{a: a.elapsed, b: b.elapsed, at}, ...old].slice(0, 3));
    } catch {
      setHint('Bluetooth unavailable');
    } finally {
      setRunning('');
    }
  };
  const last = runs.filter((r) => now - r.at < 90000)[0];
  const fmt = (n: number) => (n < 0 ? 'No reply' : `${n} ms`);
  return (
    <View style={{gap: 8, marginTop: 10}}>
      <Text style={s.title}>Relay Check</Text>
      {ends.map((id, i) => (
        <View key={i} style={{gap: 4}}>
          <TextInput
            accessibilityLabel={i ? 'Device B' : 'Device A'}
            value={id}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!running}
            style={s.input}
            placeholder={i ? 'Device B ID' : 'Device A ID'}
            onChangeText={(v) => change(i, v)}
          />
          {peers.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              {peers.map((p) => (
                <Pressable disabled={!!running} key={p.id} onPress={() => change(i, p.nodeId || p.id)}>
                  <Text style={s.link}>{p.name}</Text>
                </Pressable>
              ))}
            </ScrollView>
          )}
        </View>
      ))}
      <Pressable disabled={!!running} onPress={test} style={s.btn}>
        <Text style={s.btnText}>{running || 'Test Both'}</Text>
      </Pressable>
      {last && <Text style={s.result}>A: {fmt(last.a)} · B: {fmt(last.b)}</Text>}
      {!!hint && <Text style={s.hint}>{hint}</Text>}
    </View>
  );
}

const s = StyleSheet.create({
  title: {fontWeight: '800', color: '#0f172a', fontSize: 13},
  input: {backgroundColor: '#f1f5f9', padding: 10, color: '#0f172a', borderRadius: 8, fontSize: 13},
  link: {paddingHorizontal: 10, paddingVertical: 5, color: '#0f766e', fontWeight: '700', fontSize: 12},
  btn: {backgroundColor: '#0f766e', borderRadius: 10, padding: 11},
  btnText: {color: '#fff', fontWeight: '700', textAlign: 'center', fontSize: 13},
  result: {fontWeight: '700', color: '#0f172a', fontSize: 12},
  hint: {color: '#b45309', fontSize: 12, fontWeight: '600'},
});
