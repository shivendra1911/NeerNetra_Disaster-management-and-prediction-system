import React,{useState,useEffect} from 'react';
import {Text,View,Pressable,StyleSheet} from 'react-native';
import type {MeshPeer} from '../types';
import {meshEngine} from '../services/bluetoothMesh';

interface BluetoothWalkieTalkieProps {
  peers?: MeshPeer[];
  onCallPeer?: (peer: MeshPeer) => void;
  onOpenChatWithPeer?: (peer: MeshPeer) => void;
  onGroupEmergencyCall?: () => void;
}

// One dialler and one recording HUD. This list never falls back to a group destination.
export function BluetoothWalkieTalkie({peers=[],onCallPeer,onOpenChatWithPeer}:BluetoothWalkieTalkieProps){
  const [messages,setMessages]=useState(()=>meshEngine.getMeshChatMessages());
  const [all,setAll]=useState(false);
  useEffect(()=>meshEngine.subscribeMessages(()=>setMessages(meshEngine.getMeshChatMessages())),[]);
  return <View style={s.card}>
    <Text style={s.title}>Mesh contacts · {peers.length}</Text>
    <Text style={s.body}>Match the ID on the other phone. A saved contact may be offline.</Text>
    {peers.map(p=>{
      const id=p.nodeId||p.id;
      return <View key={p.id} style={s.row}>
        <View style={{flex:1}}><Text style={s.title}>{p.name}</Text><Text selectable style={s.body}>{id}</Text>
        <Text style={s.body}>{p.status==='IDLE'||p.status==='PREVIOUSLY_SEEN'?'Last seen':p.hopCount?p.hopCount+' hop(s)':'Route unknown'}</Text></View>
        <Pressable onPress={()=>onCallPeer?.(p)}><Text style={s.link}>Call</Text></Pressable>
        <Pressable onPress={()=>onOpenChatWithPeer?.(p)}><Text style={s.link}>Message</Text></Pressable>
      </View>;
    })}
    <Text style={s.title}>Recent messages</Text>
    {!messages.length&&<Text style={s.body}>No messages this session.</Text>}
    {messages.slice(all?0:-6).reverse().map(msg=><View key={msg.id} style={s.bubble}>
      <Text style={s.body}>{msg.senderName} · {msg.senderId.slice(-6)} · {msg.timestamp}</Text>
      <Text selectable style={{color:'#10263f',fontSize:15}}>{msg.text}</Text>
      {msg.senderName!=='You'&&<Pressable onPress={()=>onOpenChatWithPeer?.(peers.find(p=>(p.nodeId||p.id)===msg.senderId)||
        {id:msg.senderId,name:msg.senderName,signalStrength:0,relayedPacketsCount:0})}>
        <Text style={s.link}>Reply to {msg.senderId}</Text></Pressable>}
    </View>)}
    {messages.length>6&&<Pressable onPress={()=>setAll(!all)}><Text style={s.link}>{all?'Show recent':'View all messages'}</Text></Pressable>}
  </View>;
}
const s=StyleSheet.create({card:{backgroundColor:'white',borderRadius:16,padding:15,gap:10,marginVertical:12},
  title:{color:'#10263f',fontSize:15,fontWeight:'800'},body:{fontSize:12,color:'#4b6075'},
  link:{fontWeight:'700',color:'#066a78',padding:8},row:{flexDirection:'row',alignItems:'center',paddingVertical:8,borderBottomWidth:1,borderColor:'#dce7e9'},
  bubble:{borderRadius:10,padding:10,gap:4,backgroundColor:'#eff5f7'}});
