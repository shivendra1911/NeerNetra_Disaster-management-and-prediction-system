import React, {useState, useEffect} from 'react';
import {Text, TextInput, View, Pressable, ScrollView, StyleSheet} from 'react-native';
import {checkBleRoute} from '../services/gattServerBridge';
import type {MeshPeer} from '../types';

export function validNode(id: string, me: string) {
  return !!me && /^[a-z0-9_-]{1,64}$/i.test(id) && id.toLowerCase() !== me.toLowerCase()
    && !/^(broadcast|group_call|me|self)$/i.test(id);
}

export function RelayGuide({me,peers}: {me:string;peers:MeshPeer[]}) {
  const [ends, setEnds] = useState(['','']);
  const [running,setRunning] = useState('');
  const [hint,setHint] = useState('');
  const [runs,setRuns] = useState<{a:number;b:number;at:number}[]>([]);
  const [now,tick] = useState(Date.now);
  useEffect(()=>{const t=setInterval(()=>tick(Date.now()),2000);return ()=>clearInterval(t);},[]);
  const change=(i:number,id:string)=>{
    setEnds(ends.map((v,j)=>i===j?id.trim():v)); setRuns([]); setHint('');
  };
  const test=async()=>{
    if (running) return;
    if (!ends.every(id=>validNode(id,me)) || ends[0].toLowerCase()===ends[1].toLowerCase()) {
      setHint('Choose two different remote node IDs.'); return;
    }
    setHint('');
    try {
      const at=Date.now();
      setRunning('Testing A...');
      const a=await checkBleRoute(ends[0]);
      setRunning('Testing B...');
      const b=await checkBleRoute(ends[1]);
      tick(Date.now());
      setRuns(old=>[{a:a.elapsed,b:b.elapsed,at},...old].slice(0,3));
    } catch { setHint('Check Bluetooth and wait for any active test to finish.'); }
    finally {setRunning('');}
  };
  const recent=runs.filter(r=>now-r.at<90000), last=recent[0];
  const both=recent.filter(r=>r.a>=0 && r.b>=0).length;
  const advice=!last ? (runs.length?'Results expired. Test again.':'Test from a safe spot between two teams.')
    :last.a<0&&last.b<0?'Neither replied. Check both radios or add a relay.'
    :last.a<0||last.b<0?'No reply from '+(last.a<0?'A':'B')+'. If safe, try a position nearer that team and retest both.'
    :both<2?'Both replied once. Hold position and retest.'
    :'Both replied repeatedly. Ask A to test B and check for your ID in the path.';
  const fmt=(n:number)=>n<0?'No reply':n+' ms';
  return <View style={{gap:8,marginTop:12}}>
    <Text style={s.title}>Relay placement</Text>
    <Text style={s.note}>Round trips from this phone. Two replies alone cannot prove traffic crosses it.</Text>
    {ends.map((id,i)=><View key={i}>
      <TextInput accessibilityLabel={'Endpoint '+(i?'B':'A')} value={id} autoCapitalize="none" autoCorrect={false}
        editable={!running} style={s.input} placeholder={(i?'B':'A')+'  /  Team node ID'} onChangeText={v=>change(i,v)}/>
      <ScrollView horizontal>{peers.map(p=><Pressable disabled={!!running} key={p.id} onPress={()=>change(i,p.nodeId||p.id)}>
        <Text style={s.link}>{p.name} / {(p.nodeId||p.id).slice(-6)}</Text></Pressable>)}</ScrollView>
    </View>)}
    <Pressable disabled={!!running} onPress={test} style={{backgroundColor:'#115e59',borderRadius:10,padding:12}}>
      <Text style={{color:'white',fontWeight:'700',textAlign:'center'}}>{running||'Test both teams'}</Text>
    </Pressable>
    {last && <Text style={s.title}>A {fmt(last.a)}   B {fmt(last.b)}   /   Both {both} of {recent.length}</Text>}
    <Text style={s.note}>{hint||advice}</Text>
  </View>;
}
const s=StyleSheet.create({title:{fontWeight:'800',color:'#10263f'},note:{color:'#41576b',lineHeight:18,fontSize:13},
  input:{backgroundColor:'#f1f5f9',padding:10,color:'#10263f',borderRadius:8},link:{padding:8,color:'#0f766e',fontWeight:'700'}});
