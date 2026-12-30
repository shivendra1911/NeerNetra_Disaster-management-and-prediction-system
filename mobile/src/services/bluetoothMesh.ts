/**
 * NeerNetra Real Bluetooth Mesh Engine
 * =====================================
 * Implements BitChat-style BLE mesh networking for Android:
 *  - Full-duplex BLE Central (scanner) AND Peripheral (GATT Server + Advertiser)
 *  - Custom GATT Service with WRITE + NOTIFY characteristics
 *  - Collision-free connection tie-breaking by Device ID / MAC
 *  - MTU 512 negotiation for zero packet truncation
 *  - Native Audio Walkie-Talkie (AMR-NB 8kHz hardware recording & direct speaker playback)
 *  - Multi-hop TTL flooding relay (up to 7 hops)
 *  - Dedup cache and instant UI state dispatch
 */

import { Alert, Platform, PermissionsAndroid, DeviceEventEmitter } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MeshPeer, MeshChatMessage, SOSPayload } from '../types';
import { saveSOSToOfflineQueue } from './offlineStorage';
import {
  startGattServer,
  notifyAllCentrals,
  playVoiceAudio,
  playPttTone,
  startMeshForegroundService,
  wakeUpScreenAndShowCall,
  triggerNativeSosAlert,
  dismissIncomingCall,
  cancelAllVibrations,
  showNativeChatNotification,
  getLocalNodeId,
  setLocalNodeId,
  isNativeMeshActive,
  markCallAnsweredNative,
  reportNativeTremor,
  reportNativeCollapse,
  broadcastNativeQuorumAlert,
  triggerWifiDirectCall,
  triggerWifiDirectMessage,
  triggerWifiDirectVoiceBurst,
  broadcastWifiBeacon,
  clearNativeMessageCache,
  getKnownPeers,
  clearTestPeers,
  clearAllPeers,
} from './gattServerBridge';
import { audioStreamer } from './audioStreamer';
import { startBLEAdvertising } from './bleAdvertiser';

let BleManager: any;
let State: any;
if (Platform.OS !== 'web') {
  const blePlx = require('react-native-ble-plx');
  BleManager = blePlx.BleManager;
  State = blePlx.State;
} else {
  // Web Mock
  BleManager = class MockManager {
    onStateChange() {}
    startDeviceScan() {}
    stopDeviceScan() {}
    destroy() {}
    async state() { return 'PoweredOff'; }
  };
  State = { PoweredOn: 'PoweredOn', PoweredOff: 'PoweredOff' };
}

type Device = any;

// ─── NeerNetra BLE Service UUIDs ────────────────────────────────────────────
export const NEERNETRA_SERVICE_UUID = '4E656572-4E65-7472-6100-000000000001';
export const WRITE_CHAR_UUID        = '4E656572-4E65-7472-6100-000000000002'; // writable
export const NOTIFY_CHAR_UUID       = '4E656572-4E65-7472-6100-000000000003'; // notify

// ─── Message Types ───────────────────────────────────────────────────────────
export enum BLEMsgType {
  HELLO           = 0x01,  // peer announcement
  CHAT            = 0x02,  // broadcast chat
  SOS             = 0x03,  // emergency SOS
  SAFE            = 0x04,  // "I am safe" confirmation
  RELAY           = 0x05,  // multi-hop relay packet
  ACK             = 0x06,  // acknowledgement
  CALL_REQUEST    = 0x07,  // incoming call / intercom invite
  CALL_ACCEPT     = 0x08,  // call accepted by peer
  CALL_DECLINE    = 0x09,  // call rejected / busy
  CALL_END        = 0x0A,  // call terminated / hung up
  VOICE_BURST     = 0x0B,  // compressed PTT voice chunk
  TREMOR_REPORT   = 0x0C,  // landslide harmonic tremor report (1/3rd quorum)
  COLLAPSE_REPORT = 0x0D,  // building collapse kinetic report (3+ / 1/3rd quorum)
  QUORUM_ALERT    = 0x0E,  // confirmed sector evacuation & group call alert
  CACHE_DIGEST    = 0x0F,  // DTN disaster cache summary digest (Serval Rhizome style)
  CACHE_DELTA     = 0x10,  // DTN disaster cache missing/newer entries batch
  CACHE_ACK       = 0x11,  // DTN gateway portal upload confirmation ACK
}

// ─── Packet Encoder/Decoder ──────────────────────────────────────────────────
function cleanBase64(str: string): string {
  return (str || '').replace(/[\r\n\t\s]/g, '');
}

/**
 * Robustly detect NeerNetra manufacturer data across Android OEM chipsets.
 * Matches 0x4E65 ("Ne"), "NEER", "Neer", or 0xFFFF company codes.
 */
function isNeerManufacturerData(b64?: string | null): boolean {
  if (!b64) return false;
  // Direct Base64 signature substring checks
  if (
    b64.includes('ZU5O') || // 0x4E65 + 'NEER'
    b64.includes('TmVl') || // 'Neer'
    b64.includes('TkVF') || // 'NEER'
    b64.includes('RU5O') ||
    b64.includes('//9O') || // 0xFFFF + 'Neer'
    b64.includes('4E65')
  ) {
    return true;
  }
  try {
    const raw = atob(cleanBase64(b64));
    if (raw.toLowerCase().includes('neer')) return true;
    for (let i = 0; i < raw.length - 1; i++) {
      const b1 = raw.charCodeAt(i);
      const b2 = raw.charCodeAt(i + 1);
      // 0x4E ('N') + 0x65 ('e') in little or big endian
      if ((b1 === 0x4E && b2 === 0x65) || (b1 === 0x65 && b2 === 0x4E)) return true;
    }
  } catch {}
  return false;
}

export function isMacAddress(id?: string): boolean {
  if (!id) return false;
  return /^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/.test(id.trim());
}

function extractNodeIdFromManufacturerData(b64?: string | null): string | null {
  if (!b64) return null;
  try {
    const raw = atob(cleanBase64(b64));
    const idx = raw.indexOf('NEER');
    if (idx !== -1 && raw.length > idx + 4) {
      let body = raw.substring(idx + 4);
      // Skip low-power beacon flag byte 0x01
      if (body.length > 0 && body.charCodeAt(0) === 0x01) return null;
      // Strip legacy 2 trailing sequence bytes if either byte is outside [a-zA-Z0-9_-]
      if (body.length >= 10) {
        const tail2 = body.substring(body.length - 2);
        if (!/^[a-zA-Z0-9_-]{2}$/.test(tail2)) {
          body = body.substring(0, body.length - 2);
        }
      }
      const candidate = body.replace(/[^a-zA-Z0-9_-]/g, '');
      if (candidate.startsWith('dev_') && candidate.length >= 8) {
        return candidate;
      }
    }
  } catch {}
  return null;
}

export function isMockOrFalsePeer(id?: string, name?: string): boolean {
  if (!id && !name) return true;

  const idL = (id || '').trim().toLowerCase();
  const nmL = (name || '').trim().toLowerCase();
  const s = `${idL} ${nmL}`;

  return (
    idL.startsWith('mock_') ||
    idL.startsWith('test_') ||
    idL.startsWith('sim_') ||
    idL.startsWith('dummy_') ||
    idL.startsWith('fake_') ||
    idL.startsWith('seed_') ||
    idL.startsWith('cloud_device') ||
    idL === 'dev_priyanshu_phone' ||
    idL === 'dev_ramesh_kumar' ||
    idL === 'dev_katy_fuller' ||
    idL === 'dev_anita_sharma' ||
    s.includes('test node') ||
    s.includes('synthetic') ||
    s.includes('hp-i5') ||
    s.includes('priyanshu (citizen node 01)')
  );
}

function encodePacket(
  type: BLEMsgType,
  senderId: string,
  payload: string,
  ttl: number = 7,
  msgId?: string,
  targetId?: string,
  senderName?: string
): string {
  const m = msgId || (Math.random().toString(36).substring(2, 10) + Date.now().toString(36).slice(-4) + Math.floor(Math.random() * 1000).toString(36));
  let resolvedName: string | undefined = senderName;
  if (!resolvedName && payload && payload.trim().startsWith('{')) {
    try {
      const pObj = JSON.parse(payload);
      resolvedName = pObj.callerName || pObj.senderName || pObj.name;
    } catch {}
  }
  const typeLabel =
    type === BLEMsgType.CALL_REQUEST ? 'CALL_REQUEST' :
    type === BLEMsgType.CALL_ACCEPT ? 'CALL_ACCEPT' :
    type === BLEMsgType.CALL_DECLINE ? 'CALL_DECLINE' :
    type === BLEMsgType.CALL_END ? 'CALL_END' :
    type === BLEMsgType.VOICE_BURST ? 'VOICE_BURST' :
    type === BLEMsgType.TREMOR_REPORT ? 'TREMOR_REPORT' :
    type === BLEMsgType.COLLAPSE_REPORT ? 'COLLAPSE_REPORT' :
    type === BLEMsgType.QUORUM_ALERT ? 'QUORUM_ALERT' :
    type === BLEMsgType.CACHE_DIGEST ? 'CACHE_DIGEST' :
    type === BLEMsgType.CACHE_DELTA ? 'CACHE_DELTA' :
    type === BLEMsgType.CACHE_ACK ? 'CACHE_ACK' :
    type === BLEMsgType.HELLO ? 'GOSSIP' :
    type === BLEMsgType.CHAT ? 'CHAT' :
    type === BLEMsgType.SOS ? 'SOS' :
    type === BLEMsgType.SAFE ? 'SAFE' : 'BLE_PACKET';
  const envelope = {
    t: type,
    type: typeLabel,
    m,
    call_id: type === BLEMsgType.CALL_REQUEST ? `call_${m}` : undefined,
    sn: resolvedName,
    name: resolvedName,
    s: senderId,
    d: targetId || 'BROADCAST',
    path: [senderId],
    ttl,
    p: payload,
  };
  const raw = JSON.stringify(envelope);
  try {
    return btoa(unescape(encodeURIComponent(raw)));
  } catch {
    return btoa(raw.replace(/[^\x00-\xFF]/g, ''));
  }
}

function decodePacket(base64: string): {
  type: BLEMsgType;
  msgId: string;
  senderId: string;
  targetId: string;
  ttl: number;
  payload: string;
} | null {
  try {
    const trimmedInput = (base64 || '').trim();
    if (!trimmedInput) return null;
    let raw = '';
    if (trimmedInput.startsWith('{') && trimmedInput.endsWith('}')) {
      raw = trimmedInput;
    } else {
      const cleaned = cleanBase64(base64);
      if (!cleaned) return null;
      try {
        raw = decodeURIComponent(escape(atob(cleaned)));
      } catch {
        try {
          raw = atob(cleaned);
        } catch {
          raw = cleaned;
        }
      }
    }

    // 1. JSON envelope format (Modern robust)
    if (raw.startsWith('{') && raw.endsWith('}')) {
      const obj = JSON.parse(raw);
      let type: BLEMsgType = BLEMsgType.HELLO;
      if (obj.t !== undefined) {
        type = obj.t as BLEMsgType;
      } else if (obj.type) {
        const typeStr = String(obj.type).toUpperCase();
        if (typeStr === 'MESH_CALL_REQ' || typeStr === 'CALL_REQUEST' || typeStr === 'CALL_REQ') {
          type = BLEMsgType.CALL_REQUEST;
        } else if (typeStr === 'CALL_ACCEPT') {
          type = BLEMsgType.CALL_ACCEPT;
        } else if (typeStr === 'CALL_DECLINE') {
          type = BLEMsgType.CALL_DECLINE;
        } else if (typeStr === 'CALL_END') {
          type = BLEMsgType.CALL_END;
        } else if (typeStr === 'VOICE_BURST' || typeStr === 'VOICE') {
          type = BLEMsgType.VOICE_BURST;
        } else if (typeStr === 'GOSSIP' || typeStr === 'HELLO' || typeStr === 'BEACON') {
          type = BLEMsgType.HELLO;
        } else if (typeStr === 'CHAT') {
          type = BLEMsgType.CHAT;
        } else if (typeStr === 'SOS') {
          type = BLEMsgType.SOS;
        } else if (typeStr === 'SAFE') {
          type = BLEMsgType.SAFE;
        } else if (typeStr === 'ACK') {
          type = BLEMsgType.ACK;
        } else if (typeStr === 'TREMOR_REPORT') {
          type = BLEMsgType.TREMOR_REPORT;
        } else if (typeStr === 'COLLAPSE_REPORT') {
          type = BLEMsgType.COLLAPSE_REPORT;
        } else if (typeStr === 'QUORUM_ALERT') {
          type = BLEMsgType.QUORUM_ALERT;
        } else if (typeStr === 'CACHE_DIGEST') {
          type = BLEMsgType.CACHE_DIGEST;
        } else if (typeStr === 'CACHE_DELTA') {
          type = BLEMsgType.CACHE_DELTA;
        } else if (typeStr === 'CACHE_ACK') {
          type = BLEMsgType.CACHE_ACK;
        }
      }

      const msgId = obj.m || obj.msg_id || obj.call_id || `m_${Date.now()}`;
      const senderId = obj.s || obj.origin_id || obj.from || '';
      const targetId = obj.d || obj.dest_id || obj.to || 'BROADCAST';
      const ttl = obj.ttl || 1;
      let payload = '';
      if (typeof obj.p === 'string') {
        payload = obj.p;
      } else if (obj.p !== undefined) {
        payload = JSON.stringify(obj.p);
      } else {
        payload = raw;
      }

      if (senderId || obj.id || obj.neighbors) {
        return {
          type,
          msgId: String(msgId),
          senderId: senderId || obj.id || 'unknown',
          targetId: String(targetId),
          ttl: Number(ttl),
          payload,
        };
      }
    }

    // 2. Legacy fixed-offset format fallback
    if (raw.length >= 34) {
      return {
        type: raw.charCodeAt(0) as BLEMsgType,
        msgId: raw.substring(1, 17),
        senderId: raw.substring(17, 33).replace(/\0/g, ''),
        targetId: 'BROADCAST',
        ttl: raw.charCodeAt(33),
        payload: raw.substring(34),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export const KNOWN_PEERS_STORAGE_KEY = '@neernetra_known_peers';

// ─── Core BLE Mesh Manager ───────────────────────────────────────────────────
class NeerNetraBLEMesh {
  private manager: any = null;
  private connectedDevices: Map<string, Device> = new Map();
  private connectingDevices: Set<string> = new Set();
  private activePeers: Map<string, MeshPeer> = new Map();
  private chatMessages: MeshChatMessage[] = [];
  private seenMsgIds: Map<string, number> = new Map();
  private pendingRelays: Map<string, { timer: any; packet: any }> = new Map();
  private persistTimer: any = null;

  private isMessageSeen(msgId: string): boolean {
    const now = Date.now();
    for (const [id, ts] of this.seenMsgIds.entries()) {
      if (now - ts > 300000) {
        this.seenMsgIds.delete(id);
      }
    }
    if (this.seenMsgIds.size > 2000) {
      const sorted = Array.from(this.seenMsgIds.entries()).sort((a, b) => a[1] - b[1]);
      const toRemove = this.seenMsgIds.size - 1000;
      for (let i = 0; i < toRemove && i < sorted.length; i++) {
        this.seenMsgIds.delete(sorted[i][0]);
      }
    }
    return this.seenMsgIds.has(msgId);
  }

  private markMessageSeen(msgId: string) {
    this.seenMsgIds.set(msgId, Date.now());
  }

  public clearMessageCache() {
    this.seenMsgIds.clear();
    clearNativeMessageCache().catch(() => {});
    console.log('[BLE Mesh] Deduplication message cache cleared');
  }

  public async clearTestPeers(): Promise<void> {
    const nowMs = Date.now();
    for (const [id, peer] of this.activePeers.entries()) {
      const lastSeenMs = peer.lastSeen ? new Date(peer.lastSeen).getTime() : 0;
      if (isMacAddress(id) || id.startsWith('wifi:') || isMockOrFalsePeer(id, peer.name) || (nowMs - lastSeenMs > 600000)) {
        this.activePeers.delete(id);
        this.peerNodeIdToMac.delete(id);
        this.macToNodeId.delete(id);
      }
    }
    await this.persistPeers();
    await clearTestPeers();
    this.emitPeersUpdate();
    console.log('[BLE Mesh] 🧹 Test peers and stale routes purged from memory, AsyncStorage, and native storage');
  }

  public async clearAllPeers(): Promise<void> {
    this.activePeers.clear();
    this.peerNodeIdToMac.clear();
    this.macToNodeId.clear();
    try {
      await AsyncStorage.removeItem(KNOWN_PEERS_STORAGE_KEY);
      await AsyncStorage.setItem(KNOWN_PEERS_STORAGE_KEY, JSON.stringify([]));
    } catch {}
    await clearAllPeers();
    this.emitPeersUpdate();
    console.log('[BLE Mesh] 🧹 All peers cleared from memory, AsyncStorage, and native storage');
  }
  private myDeviceId: string = '';
  private myName: string = '';
  private isScanning: boolean = false;
  private isMeshStarted: boolean = false;
  private nativeDualRoleActive: boolean = false;
  private activeCallPeerId: string = '';
  private scanTimer: any = null;
  private gossipTimer: any = null;
  private presenceTimer: any = null;
  private wifiBeaconTimer: any = null;
  private voiceBuffers: Map<string, { total: number; chunks: Map<number, string>; timer: any }> = new Map();
  private notifySlices: Map<string, { total: number; chunks: Map<number, string>; timer: any }> = new Map();
  private peripheralClients: Set<string> = new Set();
  private peersListeners: Set<(peers: MeshPeer[]) => void> = new Set();
  private messageListeners: Set<(msg: MeshChatMessage) => void> = new Set();
  private incomingCallListeners: Set<(caller: any) => void> = new Set();
  private outgoingCallListeners: Set<(call: any) => void> = new Set();
  private callAnsweredListeners: Set<(peerId: string, peerName?: string) => void> = new Set();
  private callDeclinedListeners: Set<(peerId: string) => void> = new Set();
  private callEndedListeners: Set<(peerId: string) => void> = new Set();
  private voiceBurstListeners: Set<(senderId: string, base64Audio: string) => void> = new Set();
  private sosListeners: Set<(senderId: string, lat: number, lng: number) => void> = new Set();
  private peerNodeIdToMac: Map<string, string> = new Map();
  private macToNodeId: Map<string, string> = new Map();

  // Multi-listener subscription APIs (prevent single-slot callback clobbering across screens)
  public subscribeMessages(cb: (msg: MeshChatMessage) => void): () => void {
    this.messageListeners.add(cb);
    return () => { this.messageListeners.delete(cb); };
  }
  public subscribeIncomingCalls(cb: (caller: any) => void): () => void {
    this.incomingCallListeners.add(cb);
    return () => { this.incomingCallListeners.delete(cb); };
  }
  public subscribeOutgoingCalls(cb: (call: any) => void): () => void {
    this.outgoingCallListeners.add(cb);
    return () => { this.outgoingCallListeners.delete(cb); };
  }
  public subscribeCallAnswered(cb: (peerId: string, peerName?: string) => void): () => void {
    this.callAnsweredListeners.add(cb);
    return () => { this.callAnsweredListeners.delete(cb); };
  }
  public subscribeCallDeclined(cb: (peerId: string) => void): () => void {
    this.callDeclinedListeners.add(cb);
    return () => { this.callDeclinedListeners.delete(cb); };
  }
  public subscribeCallEnded(cb: (peerId: string) => void): () => void {
    this.callEndedListeners.add(cb);
    return () => { this.callEndedListeners.delete(cb); };
  }
  public subscribeVoiceBursts(cb: (senderId: string, base64Audio: string) => void): () => void {
    this.voiceBurstListeners.add(cb);
    return () => { this.voiceBurstListeners.delete(cb); };
  }
  public subscribeSOS(cb: (senderId: string, lat: number, lng: number) => void): () => void {
    this.sosListeners.add(cb);
    return () => { this.sosListeners.delete(cb); };
  }

  // Callbacks for UI updates
  public onPeersChanged?: (peers: MeshPeer[]) => void;
  public onPeerDiscovered?: (peer: MeshPeer) => void;
  public onSOSRelayed?: () => void;
  public onMessageReceived?: (msg: MeshChatMessage) => void;
  public onSOSReceived?: (senderId: string, lat: number, lng: number) => void;
  public onStateChange?: (state: string) => void;
  public onOutgoingCall?: (call: {
    id: string;
    name: string;
    distance?: number;
    hopCount?: number;
    isGroupCall?: boolean;
    transport?: string;
  }) => void;
  public onIncomingCall?: (caller: {
    id: string;
    name: string;
    distance?: number;
    hopCount?: number;
    isGroupCall?: boolean;
  }) => void;
  public onCallAnswered?: (peerId: string, peerName?: string) => void;
  public onCallDeclined?: (peerId: string) => void;
  public onCallEnded?: (peerId: string) => void;
  public onVoiceBurstReceived?: (senderId: string, base64Audio: string) => void;

  public async persistPeers(): Promise<void> {
    try {
      if (Platform.OS === 'web') return;
      const peersArray = Array.from(this.activePeers.values()).filter(
        (p) => p && p.id && !isMacAddress(p.id) && !p.id.startsWith('wifi:') && !isMockOrFalsePeer(p.id, p.name)
      );
      await AsyncStorage.setItem(KNOWN_PEERS_STORAGE_KEY, JSON.stringify(peersArray));
    } catch (e: any) {
      console.warn('[BLE Mesh] Failed to persist peers to AsyncStorage:', e?.message);
    }
  }

  public schedulePersistPeers() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistPeers().catch(() => {});
    }, 800);
  }

  public async loadPersistedPeers(): Promise<void> {
    try {
      if (Platform.OS === 'web') return;
      const raw = await AsyncStorage.getItem(KNOWN_PEERS_STORAGE_KEY);
      const nowMs = Date.now();
      if (raw) {
        const storedPeers: MeshPeer[] = JSON.parse(raw);
        if (Array.isArray(storedPeers)) {
          for (const p of storedPeers) {
            if (!p || !p.id) continue;
            if (isMacAddress(p.id) || p.id.startsWith('wifi:')) continue;
            if (this.myDeviceId && p.id.toLowerCase() === this.myDeviceId.toLowerCase()) continue;
            if (isMockOrFalsePeer(p.id, p.name)) continue;
            if (p.hopCount && p.hopCount > 16) continue;
            if (p.distanceMeters && p.distanceMeters > 4000) continue;
            const lastSeenTime = p.lastSeen ? new Date(p.lastSeen).getTime() : 0;
            if (nowMs - lastSeenTime > 600000) continue; // Purge stale peers older than 10 minutes (600,000 ms)
            const ageMs = nowMs - lastSeenTime;
            const isOffline = ageMs > 300000;
            const isIdle = ageMs > 30000 && !isOffline;
            const peer: MeshPeer = {
              ...p,
              lastSeen: p.lastSeen ? new Date(p.lastSeen) : new Date(),
              status: p.status === 'SOS' ? 'SOS' : (isOffline ? 'PREVIOUSLY_SEEN' : (isIdle ? 'IDLE' : 'SAFE')),
            };
            this.activePeers.set(peer.id, peer);
          }
          console.log(`[BLE Mesh] 💾 Loaded ${this.activePeers.size} persistent peers from AsyncStorage`);
        }
      }

      // Query native known peers from NeerNetraNativeMeshManager routing table
      const nativePeers = await getKnownPeers();
      if (Array.isArray(nativePeers) && nativePeers.length > 0) {
        for (const np of nativePeers) {
          if (!np || !np.id) continue;
          if (this.myDeviceId && np.id.toLowerCase() === this.myDeviceId.toLowerCase()) continue;
          if (isMockOrFalsePeer(np.id, np.name)) continue;
          if (np.hopCount && np.hopCount > 16) continue;
          if (np.distanceMeters && np.distanceMeters > 4000) continue;
          const existing = this.activePeers.get(np.id);
          const hops = np.hopCount || (existing?.hopCount || 1);
          if (hops > 16) continue;
          const isRelayed = hops > 1;
          const dist = np.distanceMeters || (isRelayed ? hops * 200 : 45);
          if (dist > 4000) continue;
          const lastSeenTime = np.lastSeen ? Number(np.lastSeen) : (existing?.lastSeen ? new Date(existing.lastSeen).getTime() : nowMs);
          if (nowMs - lastSeenTime > 600000) continue; // Purge stale native peers older than 10 minutes (600,000 ms)
          const ageMs = nowMs - lastSeenTime;
          const isOffline = ageMs > 300000;
          const isIdle = ageMs > 30000 && !isOffline;
          const merged: MeshPeer = {
            id: np.id,
            nodeId: np.id,
            name: np.name || (existing ? existing.name : `Citizen [${np.id.slice(-4)}]`),
            signalStrength: np.rssi || (existing ? existing.signalStrength : -65),
            relayedPacketsCount: existing ? existing.relayedPacketsCount : 0,
            role: isRelayed ? 'Mesh Relay Node' : 'Citizen Node',
            distanceMeters: dist,
            status: (np.status === 'SOS' || existing?.status === 'SOS') ? 'SOS' : (isOffline ? 'PREVIOUSLY_SEEN' : (isIdle ? 'IDLE' : 'SAFE')),
            lastSeen: new Date(lastSeenTime),
            hopCount: hops,
            nextHop: np.nextHop || existing?.nextHop,
            batteryLevel: np.battery || existing?.batteryLevel || 85,
            lat: np.lat || existing?.lat,
            lng: np.lng || existing?.lng,
          };
          this.activePeers.set(np.id, merged);
          if (np.nextHop && isMacAddress(np.nextHop) && !isMacAddress(np.id)) {
            this.peerNodeIdToMac.set(np.id, np.nextHop);
            this.macToNodeId.set(np.nextHop, np.id);
            this.activePeers.delete(np.nextHop);
          }
        }
        console.log(`[BLE Mesh] 🗺️ Ingested ${nativePeers.length} native known routes from GATT module`);
      }

      if (this.myDeviceId) {
        this.activePeers.delete(this.myDeviceId);
      }

      // Clean out any test or mock peers that may have crept into activePeers
      for (const [id, peer] of this.activePeers.entries()) {
        if (isMockOrFalsePeer(id, peer.name)) {
          this.activePeers.delete(id);
          this.peerNodeIdToMac.delete(id);
          this.macToNodeId.delete(id);
        }
      }
      this.emitPeersUpdate();
    } catch (e: any) {
      console.warn('[BLE Mesh] Error loading persisted/native peers:', e?.message);
    }
  }

  constructor() {
    this.loadPersistedPeers().catch(() => {});
  }

  /** Subscribe to peer updates (supports multiple concurrent UI listeners) */
  public subscribePeers(callback: (peers: MeshPeer[]) => void): () => void {
    this.peersListeners.add(callback);
    callback(this.getConnectedPeers());
    return () => {
      this.peersListeners.delete(callback);
    };
  }

  private setupStateListener() {
    if (!this.manager) return;
    try {
      this.manager.onStateChange((state: any) => {
        console.log('[BLE Mesh] Bluetooth state changed:', state);
        if (this.onStateChange) this.onStateChange(state);
        if (state === State.PoweredOff || state === State.Resetting) {
          this.isScanning = false;
          this.connectedDevices.clear();
          this.connectingDevices.clear();
          this.peripheralClients.clear();
        } else if (state === State.PoweredOn) {
          if (!this.isMeshStarted) {
            this.startMesh().catch((e) => console.warn('[BLE Mesh] startMesh error:', e));
          } else {
            this.startScanning().catch((e) => console.warn('[BLE Mesh] restart startScanning error:', e));
          }
        }
      }, true);
    } catch (e) {
      console.warn('[BLE Mesh] setupStateListener error:', e);
    }
  }

  // ── Permissions ────────────────────────────────────────────────────────────
  async requestAndroidPermissions(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;

    try {
      const apiLevel = parseInt(String(Platform.Version), 10);

      if (apiLevel >= 31) {
        // Android 12+ requires runtime Nearby Devices + Mic + Location
        const perms = [
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE,
          PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
          PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        ];

        if (apiLevel >= 33 && (PermissionsAndroid.PERMISSIONS as any).NEARBY_WIFI_DEVICES) {
          perms.push((PermissionsAndroid.PERMISSIONS as any).NEARBY_WIFI_DEVICES);
        }
        if (apiLevel >= 33 && (PermissionsAndroid.PERMISSIONS as any).POST_NOTIFICATIONS) {
          perms.push((PermissionsAndroid.PERMISSIONS as any).POST_NOTIFICATIONS);
        }

        const results = await PermissionsAndroid.requestMultiple(perms);
        const allGranted = Object.values(results).every(
          (r) => r === PermissionsAndroid.RESULTS.GRANTED
        );
        return allGranted;
      } else {
        // Android < 12
        const perms = [
          PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
          PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        ];
        const results = await PermissionsAndroid.requestMultiple(perms);
        return Object.values(results).every((r) => r === PermissionsAndroid.RESULTS.GRANTED);
      }
    } catch (err) {
      console.warn('[BLE Mesh] Permission request error:', err);
      return false;
    }
  }

  // ── Initialise ─────────────────────────────────────────────────────────────
  async init(deviceId?: string, userName?: string): Promise<boolean> {
    // Always prefer native Android's persistent 14-char local_node_id so advertising & mesh stay synced!
    let nativeId = '';
    if (Platform.OS === 'android') {
      nativeId = await getLocalNodeId();
    }
    const candidateId = nativeId || deviceId || 'dev_' + Math.random().toString(16).substring(2, 12);
    this.myDeviceId = candidateId.trim();
    this.myName = userName || `Citizen [${this.myDeviceId.slice(-4)}]`;

    if (Platform.OS === 'android' && !nativeId) {
      setLocalNodeId(this.myDeviceId).catch(() => {});
    }

    // Remove only exact self-ID entries (never filter peers sharing a model/default name!)
    for (const [id] of this.activePeers.entries()) {
      if (id.toLowerCase() === this.myDeviceId.toLowerCase()) {
        this.activePeers.delete(id);
        this.peerNodeIdToMac.delete(id);
        this.macToNodeId.delete(id);
      }
    }
    await this.loadPersistedPeers();

    try {
      await this.requestAndroidPermissions();

      if (Platform.OS === 'android') {
        await startMeshForegroundService().catch(() => {});
        await this.startMesh();
        // Only fall back to JS react-native-ble-plx if native dual-role mesh failed to initialize
        if (!this.nativeDualRoleActive && BleManager && !this.manager) {
          try {
            this.manager = new BleManager();
            this.setupStateListener();
            const state = await this.manager.state();
            if (state === State.PoweredOn) {
              await this.startScanning();
            }
          } catch (e) {
            console.warn('[BLE Mesh] Fallback BleManager init error:', e);
          }
        }
        return true;
      }

      if (!this.manager && Platform.OS === 'ios' && BleManager) {
        try {
          this.manager = new BleManager();
          this.setupStateListener();
          const state = await this.manager.state();
          if (state === State.PoweredOn && !this.isMeshStarted) {
            await this.startMesh();
          }
        } catch (e) {
          console.warn('[BLE Mesh] Could not instantiate BleManager:', e);
        }
      }

      return true;
    } catch (fatalErr) {
      console.warn('[BLE Mesh] Init error safely handled:', fatalErr);
      return false;
    }
  }

  // ── Start Mesh (Scan + Advertise cycle) ────────────────────────────────────
  async startMesh() {
    if (this.isMeshStarted) return;
    this.isMeshStarted = true;
    console.log('[BLE Mesh] Starting NeerNetra mesh network for:', this.myName);

    // 1. Start native GATT Server + Advertising (Peripheral mode)
    try {
      const gattStarted = await startGattServer(
        this.myName || 'NeerNetra Node',
        (fromDevice, data) => {
          this.handleIncomingPacket(fromDevice, data, true);
        },
        (clientAddress) => {
          console.log('[BLE Mesh] Remote device connected as Central to us:', clientAddress);
          this.peripheralClients.add(clientAddress);
          const knownNodeId = this.macToNodeId.get(clientAddress);
          if (knownNodeId && !isMacAddress(knownNodeId)) {
            const existingPeer = this.activePeers.get(knownNodeId);
            if (existingPeer) {
              this.activePeers.set(knownNodeId, { ...existingPeer, id: knownNodeId, lastSeen: new Date() });
              this.activePeers.delete(clientAddress);
              this.emitPeersUpdate();
            }
          }

          // Immediately send a HELLO via GATT notify so the peer knows we exist and replies with its canonical nodeId
          setTimeout(() => {
            const helloPayload = JSON.stringify({ name: this.myName, id: this.myDeviceId, hop_count: 1, isAck: false });
            const helloPkt = encodePacket(BLEMsgType.HELLO, this.myDeviceId, helloPayload, 7);
            notifyAllCentrals(helloPkt).catch(() => {});
            console.log(`[BLE Mesh] Sent HELLO-notify to newly connected Central: ${clientAddress}`);
          }, 500);
        },
        (clientAddress) => {
          console.log('[BLE Mesh] Remote Central disconnected from our server:', clientAddress);
          this.peripheralClients.delete(clientAddress);
          const knownNodeId = this.macToNodeId.get(clientAddress);
          if (knownNodeId && !isMacAddress(knownNodeId)) {
            const existing = this.activePeers.get(knownNodeId);
            if (existing && !this.connectedDevices.has(clientAddress)) {
              this.activePeers.set(knownNodeId, { ...existing, id: knownNodeId, lastSeen: new Date() });
              this.emitPeersUpdate();
            }
          }
        },
        // Native scanner callback: Java found a NeerNetra peer via its own BLE scan or multi-hop routing table
        (nativeDeviceId, nativeDeviceName, rssi, nativeHopCount, nativeDistanceMeters, bleAddress, transport) => {
          if (!nativeDeviceId) return;
          if (this.myDeviceId && nativeDeviceId.toLowerCase() === this.myDeviceId.toLowerCase()) return;
          if (isMockOrFalsePeer(nativeDeviceId, nativeDeviceName)) return;
          if (nativeHopCount && nativeHopCount > 16) return;
          if (nativeDistanceMeters && nativeDistanceMeters > 4000) return;

          if (bleAddress && isMacAddress(bleAddress) && !isMacAddress(nativeDeviceId)) {
            this.peerNodeIdToMac.set(nativeDeviceId, bleAddress);
            this.macToNodeId.set(bleAddress, nativeDeviceId);
            this.activePeers.delete(bleAddress);
          }

          const canonicalId = isMacAddress(nativeDeviceId)
            ? (this.macToNodeId.get(nativeDeviceId) || nativeDeviceId)
            : nativeDeviceId;
          if (canonicalId !== nativeDeviceId) {
            this.activePeers.delete(nativeDeviceId);
          }

          const hopCount = nativeHopCount || 1;
          if (hopCount > 16) return;

          // Only insert into activePeers once canonical non-MAC nodeId is known
          if (!isMacAddress(canonicalId) && !canonicalId.startsWith('wifi:')) {
            const existing = this.activePeers.get(canonicalId);
            const resolvedName = (nativeDeviceName && !nativeDeviceName.startsWith('Citizen_'))
              ? nativeDeviceName
              : (existing?.name || `Citizen [${canonicalId.replace(/[^a-zA-Z0-9]/g, '').slice(-4)}]`);
            const isRelayed = hopCount > 1;
            const peer: MeshPeer = {
              id: canonicalId,
              nodeId: canonicalId,
              name: existing?.name && !existing.name.startsWith('Citizen_') ? existing.name : resolvedName,
              signalStrength: rssi,
              relayedPacketsCount: existing ? existing.relayedPacketsCount : 0,
              role: isRelayed ? 'Mesh Relay Node' : 'Citizen Node',
              distanceMeters: nativeDistanceMeters || (existing?.distanceMeters && !isRelayed ? existing.distanceMeters : (isRelayed ? hopCount * 200 : this.rssiToDistance(rssi))),
              status: existing ? existing.status : 'SAFE',
              lastSeen: new Date(),
              hopCount,
            };
            this.activePeers.set(canonicalId, peer);
            this.emitPeersUpdate();
          }

          // When native dual-role mesh is active on Android, Java owns Central BluetoothGatt connections!
          if (this.nativeDualRoleActive) return;

          // Fallback JS Central connect (only when native dual-role unavailable)
          const targetBleMac = (bleAddress && isMacAddress(bleAddress))
            ? bleAddress
            : (isMacAddress(nativeDeviceId) ? nativeDeviceId : this.peerNodeIdToMac.get(canonicalId));
          if (targetBleMac && isMacAddress(targetBleMac) && hopCount === 1) {
            if (!this.connectedDevices.has(targetBleMac) &&
                !this.connectingDevices.has(targetBleMac) &&
                !this.peripheralClients.has(targetBleMac)) {
              const myId = (this.myDeviceId || '').toLowerCase();
              const peerId = (canonicalId || targetBleMac).toLowerCase();
              if (myId < peerId) {
                this.connectToPeer(targetBleMac).catch(() => {});
              } else {
                setTimeout(() => {
                  if (
                    !this.connectedDevices.has(targetBleMac) &&
                    !this.connectingDevices.has(targetBleMac) &&
                    !this.peripheralClients.has(targetBleMac)
                  ) {
                    this.connectToPeer(targetBleMac).catch(() => {});
                  }
                }, 2500);
              }
            }
          }
        }
      );
      console.log('[BLE Mesh] Native Dual-Role Mesh started:', gattStarted);
      this.nativeDualRoleActive = Boolean(gattStarted) || (await isNativeMeshActive());
      await startMeshForegroundService();
      if (!gattStarted) {
        await startBLEAdvertising(this.myName || 'NeerNetra Node');
      }
    } catch (e) {
      console.warn('[BLE Mesh] Advertising init warning:', e);
    }

    // 2. Skip duplicate JS react-native-ble-plx scanning when native dual-role mesh owns Central+Peripheral
    if (!this.nativeDualRoleActive) {
      try {
        await this.startScanning();
      } catch (e) {
        console.warn('[BLE Mesh] BLE startScanning warning (BT off or busy):', e);
      }
    } else {
      console.log('[BLE Mesh] Delegating BLE Central+Peripheral & Wi-Fi scanning to 24/7 native engine (zero GATT 133 / scan-throttle collisions)');
    }

    // 3. Only run JS gossip/wifi timers as fallback; native service runs them 24/7 when active
    if (!this.nativeDualRoleActive) {
      if (this.gossipTimer) clearInterval(this.gossipTimer);
      this.gossipTimer = setInterval(() => {
        this.broadcastDistanceVectorGossip().catch(() => {});
      }, 7000);

      if (this.presenceTimer) clearInterval(this.presenceTimer);
      this.presenceTimer = setInterval(() => {
        this.broadcastPresenceKeepalive().catch(() => {});
      }, 25000);

      if (this.wifiBeaconTimer) clearInterval(this.wifiBeaconTimer);
      this.wifiBeaconTimer = setInterval(() => {
        broadcastWifiBeacon().catch(() => {});
      }, 5000);
    }
  }

  public async broadcastPresenceKeepalive(): Promise<void> {
    try {
      const payload = JSON.stringify({
        id: this.myDeviceId,
        name: this.myName || 'Citizen Node',
        hop_count: 1,
        status: 'SAFE',
        timestamp: Date.now(),
        isPresenceKeepalive: true,
      });
      await this.broadcastToAll(BLEMsgType.HELLO, payload, 7, undefined, this.myDeviceId, 'BROADCAST');
      console.log(`[BLE Mesh] 💓 Broadcast 25s presence keepalive HELLO packet from ${this.myDeviceId}`);
    } catch (e: any) {
      console.warn('[BLE Mesh] Presence keepalive broadcast error:', e?.message);
    }
  }

  public async broadcastDistanceVectorGossip() {
    try {
      const neighborList: Array<{
        peer_id: string;
        name: string;
        hop_count: number;
        next_hop_mac: string;
        last_seen: number;
        status?: string;
        lat?: number;
        lng?: number;
      }> = [];

      this.activePeers.forEach((p, key) => {
        if (p.id !== this.myDeviceId && !key.startsWith('wifi:') && !p.id.startsWith('wifi:') && !isMacAddress(key) && !isMacAddress(p.id)) {
          neighborList.push({
            peer_id: p.id,
            name: p.name,
            hop_count: p.hopCount || 1,
            next_hop_mac: p.nextHop || p.id,
            last_seen: Date.now(),
            status: p.status || 'SAFE',
            lat: p.lat,
            lng: p.lng,
          });
        }
      });

      const payload = JSON.stringify({
        id: this.myDeviceId,
        name: this.myName || 'Citizen Node',
        hop_count: 1,
        battery: 88,
        lat: 27.6015,
        lng: 77.5975,
        neighbors: neighborList,
        isGossip: true,
        isAck: true,
      });

      await this.broadcastToAll(BLEMsgType.HELLO, payload, 7, undefined, this.myDeviceId, 'BROADCAST');
    } catch {}
  }


  // ── Central: Scan for NeerNetra peers ─────────────────────────────────────
  async startScanning() {
    // Allow restart even if isScanning=true by always calling stopDeviceScan first
    if (!this.manager) return;

    try { this.manager.stopDeviceScan(); } catch {}
    this.isScanning = false;

    // Brief settle so the OS BLE stack fully stops the previous scan
    await new Promise((r) => setTimeout(r, 200));

    if (this.isScanning) return; // another startScanning beat us to it
    this.isScanning = true;

    console.log('[BLE Mesh] Scanning for nearby NeerNetra emergency nodes...');

    try {
      this.manager.startDeviceScan(
        null,  // No OS-level UUID filter — scan ALL BLE devices, filter in JS callback
        { allowDuplicates: true, scanMode: 2 }, // scanMode 2 = SCAN_MODE_LOW_LATENCY
        async (error: any, device: any) => {
          if (error) {
            console.warn('[BLE Mesh] Scan error, will retry:', error?.message || error?.reason);
            this.isScanning = false;
            setTimeout(() => this.startScanning(), 6000);
            return;
          }

          if (!device) return;

          const devName = (device.name || (device as any).localName || '').toLowerCase();
          const devUuids = (device.serviceUUIDs || []).map((u: string) => u.toLowerCase().replace(/-/g, ''));
          const targetUuid = NEERNETRA_SERVICE_UUID.toLowerCase().replace(/-/g, '');

          const hasNeerName = devName.includes('neer') || devName.includes('citizen');
          const hasNeerUuid = devUuids.some((u: string) => u === targetUuid || u.includes('4e656572') || u.includes('4e65'));
          const hasNeerMfr = isNeerManufacturerData(device.manufacturerData);
          const hasNeerServiceData = Boolean(
            device.serviceData &&
            Object.keys(device.serviceData).some((k) => k.toLowerCase().replace(/-/g, '').includes('4e65'))
          );

          const isNeerDevice = hasNeerName || hasNeerUuid || hasNeerMfr || hasNeerServiceData;
          if (!isNeerDevice) return; // Silently skip non-NeerNetra BLE devices

          // Only filter mock/fake peers by name AFTER confirming this is a NeerNetra device
          if (isMockOrFalsePeer(undefined, devName)) return;

          const mfrNodeId = extractNodeIdFromManufacturerData(device.manufacturerData);
          if (mfrNodeId && this.myDeviceId && mfrNodeId === this.myDeviceId) return;
          if (mfrNodeId) {
            this.peerNodeIdToMac.set(mfrNodeId, device.id);
            this.macToNodeId.set(device.id, mfrNodeId);
            this.activePeers.delete(device.id);
          }

          const canonicalId = mfrNodeId || this.macToNodeId.get(device.id) || device.id;
          if (canonicalId !== device.id) {
            this.activePeers.delete(device.id);
          }

          const peerRssi = device.rssi || -68;
          const rawName = device.name || (device as any).localName;
          const existingPeer = this.activePeers.get(canonicalId);
          const peerName = rawName && rawName.trim().length > 0
            ? rawName
            : (existingPeer?.name || `Citizen [${canonicalId.replace(/[^a-zA-Z0-9]/g, '').slice(-4)}]`);

          console.log(`[BLE Mesh] 🎯 Verified NeerNetra peer: ${canonicalId} [BLE=${device.id}] (${peerName}) [RSSI: ${peerRssi}dBm]`);

          if (!isMacAddress(canonicalId) && !canonicalId.startsWith('wifi:')) {
            const peer: MeshPeer = {
              id: canonicalId,
              nodeId: canonicalId,
              name: existingPeer?.name && !existingPeer.name.startsWith('Citizen_') ? existingPeer.name : peerName,
              signalStrength: peerRssi,
              relayedPacketsCount: existingPeer ? existingPeer.relayedPacketsCount : 0,
              role: 'Citizen Node',
              distanceMeters: existingPeer?.distanceMeters || this.rssiToDistance(peerRssi),
              status: existingPeer ? existingPeer.status : 'SAFE',
              lastSeen: new Date(),
              hopCount: 1,
            };

            this.activePeers.set(canonicalId, peer);
            this.emitPeersUpdate();
          }

          // Stale peer maintenance: In disaster offline mesh, keep known peers persistent (mark IDLE instead of deleting)
          const nowMs = Date.now();
          this.activePeers.forEach((p, id) => {
            const mac = this.peerNodeIdToMac.get(id) || id;
            const isConn = this.connectedDevices.has(id) || this.connectedDevices.has(mac) ||
                           this.peripheralClients.has(id) || this.peripheralClients.has(mac);
            if (!isConn) {
              if (p.lastSeen && (nowMs - new Date(p.lastSeen).getTime() > 240000)) {
                if (p.status !== 'SOS') {
                  p.status = 'IDLE';
                }
              }
            }
          });

          // Connect in background if not already connected in either Central or Peripheral role
          const isAlreadyConnected = this.connectedDevices.has(device.id) ||
                                     this.connectingDevices.has(device.id) ||
                                     this.peripheralClients.has(device.id);
          if (!isAlreadyConnected) {
            const myId = (this.myDeviceId || '').toLowerCase();
            const peerId = (canonicalId || device.id || '').toLowerCase();
            const shouldInitiate = myId < peerId;
            if (shouldInitiate) {
              this.connectToPeer(device).catch(() => {});
            } else {
              setTimeout(() => {
                if (
                  !this.connectedDevices.has(device.id) &&
                  !this.connectingDevices.has(device.id) &&
                  !this.peripheralClients.has(device.id)
                ) {
                  this.connectToPeer(device).catch(() => {});
                }
              }, 2500);
            }
          }
        }
      );
    } catch (scanErr: any) {
      console.warn('[BLE Mesh] startDeviceScan call error:', scanErr?.message);
      this.isScanning = false;
      setTimeout(() => this.startScanning(), 8000);
      return;
    }

    // Passive watchdog: only restart scan if scanner became completely idle (> 3 minutes without results)
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = setInterval(() => {
      if (this.manager && !this.isScanning) {
        this.startScanning().catch(() => {});
      }
    }, 180000);
  }

  async triggerManualScan(): Promise<MeshPeer[]> {
    console.log('[Dual-Radio Mesh] Manual scan triggered by user');
    // 1. Trigger immediate Wi-Fi discovery beacon over UDP 8765 / Wi-Fi Direct
    broadcastWifiBeacon().catch(() => {});

    // 2. Only cycle JS ble-plx scanner when native dual-role engine isn't active
    //    (prevents Android 5-scans/30s throttling & GATT 133 disconnects on tab switches!)
    if (!this.nativeDualRoleActive && this.manager) {
      try { this.manager.stopDeviceScan(); } catch {}
      this.isScanning = false;
      try {
        await this.startScanning();
      } catch (e) {
        console.warn('[Dual-Radio Mesh] BLE scan start warning:', e);
      }
    }

    // 3. Reload active peers from native dual-role routing table
    await this.loadPersistedPeers();
    return this.getConnectedPeers();
  }

  stopScanning() {
    this.manager?.stopDeviceScan();
    this.isScanning = false;
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
  }

  // ── Connect to a discovered peer ───────────────────────────────────────────
  private async connectToPeer(deviceOrId: Device | string) {
    const rawId = typeof deviceOrId === 'string' ? deviceOrId : deviceOrId.id;
    const devId = typeof deviceOrId === 'string'
      ? (isMacAddress(rawId) ? rawId : (this.peerNodeIdToMac.get(rawId) || ''))
      : rawId;
    if (!devId || !isMacAddress(devId)) {
      return;
    }
    if (
      this.connectingDevices.has(devId) ||
      this.connectedDevices.has(devId) ||
      this.peripheralClients.has(devId)
    ) {
      return;
    }

    this.connectingDevices.add(devId);

    // Anti-collision jitter: prevent simultaneous connection collision (GATT 133)
    const jitter = ((devId.charCodeAt(devId.length - 1) || 0) % 4) * 350;
    if (jitter > 0) {
      await new Promise((r) => setTimeout(r, jitter));
    }
    if (this.connectedDevices.has(devId) || this.peripheralClients.has(devId)) {
      this.connectingDevices.delete(devId);
      return;
    }

    try {
      console.log(`[BLE Mesh] Handshaking connection to ${devId}...`);

      let connected: Device;
      if (typeof deviceOrId === 'string') {
        connected = await this.manager.connectToDevice(devId, { autoConnect: false, timeout: 6000 });
      } else {
        connected = await deviceOrId.connect({ timeout: 6000 });
      }

      // Request MTU 512 — ALWAYS record actual negotiated MTU (default 23 on failure, never fake 512!)
      try {
        const withMtu = await connected.requestMTU(512);
        if (withMtu) {
          connected = withMtu;
          const negotiated = Number((withMtu as any).mtu || 23);
          (connected as any).mtu = negotiated >= 23 ? negotiated : 23;
        } else {
          (connected as any).mtu = 23;
        }
      } catch {
        (connected as any).mtu = 23;
      }

      const discovered = await connected.discoverAllServicesAndCharacteristics();
      const services = await discovered.services();
      const targetUuid = NEERNETRA_SERVICE_UUID.toLowerCase().replace(/-/g, '');
      const neerNetraService = services.find(
        (s: any) => s.uuid.toLowerCase().replace(/-/g, '') === targetUuid
      );

      if (!neerNetraService) {
        console.log(`[BLE Mesh] Device ${devId} is not NeerNetra service — cancelling.`);
        await connected.cancelConnection();
        return;
      }

      this.connectedDevices.set(devId, discovered);

      const canonicalId = this.macToNodeId.get(devId) || devId;
      if (canonicalId !== devId) {
        this.activePeers.delete(devId);
      }
      if (!isMacAddress(canonicalId)) {
        const existingPeer = this.activePeers.get(canonicalId) || this.activePeers.get(devId);
        const peer: MeshPeer = {
          id: canonicalId,
          nodeId: canonicalId,
          name: existingPeer?.name || discovered.name || `Citizen [${canonicalId.replace(/[^a-zA-Z0-9]/g, '').slice(-4)}]`,
          signalStrength: discovered.rssi || -70,
          relayedPacketsCount: existingPeer ? existingPeer.relayedPacketsCount : 0,
          role: 'Citizen Node',
          distanceMeters: existingPeer?.distanceMeters || this.rssiToDistance(discovered.rssi || -70),
          status: existingPeer ? existingPeer.status : 'SAFE',
          lastSeen: new Date(),
          hopCount: 1,
        };

        this.activePeers.set(canonicalId, peer);
        this.emitPeersUpdate();
      }

      // Subscribe to notify characteristic
      await this.subscribeToNotifications(discovered);

      // Send HELLO packet to announce ourselves
      await this.sendToPeer(discovered, BLEMsgType.HELLO, JSON.stringify({
        name: this.myName,
        id: this.myDeviceId,
        hop_count: 1,
      }), 7);

      discovered.onDisconnected(() => {
        console.log(`[BLE Mesh] Peer Central-connection dropped: ${devId}`);
        this.connectedDevices.delete(devId);
        const mappedId = this.macToNodeId.get(devId) || devId;
        if (!this.peripheralClients.has(devId)) {
          const existing = this.activePeers.get(mappedId);
          if (existing) {
            this.activePeers.set(mappedId, { ...existing, lastSeen: new Date() });
          }
        }
        this.emitPeersUpdate();
      });

    } catch (err: any) {
      const errMsg = (err?.message || '').toLowerCase();
      if (errMsg.includes('already connected')) {
        console.log(`[BLE Mesh] Device ${devId} is already connected at OS level — adopting.`);
        try {
          const knownDevices = await this.manager.devices([devId]);
          if (knownDevices && knownDevices.length > 0) {
            const dev = knownDevices[0];
            const discovered = await dev.discoverAllServicesAndCharacteristics();
            (discovered as any).mtu = Number((dev as any).mtu || 23);
            await this.subscribeToNotifications(discovered);
            this.connectedDevices.set(devId, discovered);
            console.log(`[BLE Mesh] ✅ Adopted connected device: ${devId}`);
          }
        } catch (adoptErr: any) {
          console.warn('[BLE Mesh] Failed to adopt connected device:', adoptErr?.message);
        }
      } else {
        console.log(`[BLE Mesh] Connection to ${devId} notice:`, err?.message);
      }
    } finally {
      this.connectingDevices.delete(devId);
    }
  }

  // ── Subscribe to notifications from a peer ─────────────────────────────────
  private async subscribeToNotifications(device: Device) {
    try {
      device.monitorCharacteristicForService(
        NEERNETRA_SERVICE_UUID,
        NOTIFY_CHAR_UUID,
        (error: any, characteristic: any) => {
          if (error) return;
          if (!characteristic?.value) return;
          this.handleIncomingPacket(device.id, characteristic.value);
        }
      );
    } catch (err: any) {
      console.warn('[BLE Mesh] Subscribe failed:', err?.message);
    }
  }

  // ── Sliced Write Fallback for unnegotiated MTU (Safe chunks adapted to MTU) ──
  private async sendSlicedWriteToPeer(device: Device, rawBase64Packet: string): Promise<boolean> {
    try {
      let rawString = '';
      try {
        rawString = atob(cleanBase64(rawBase64Packet));
      } catch {
        rawString = rawBase64Packet;
      }
      const rawLen = rawString.length;
      const mtu = Math.max(23, Number((device as any).mtu || 23));
      const maxAttrLen = Math.max(20, Math.min(509, mtu - 3));
      const stdSliceSize = Math.max(16, maxAttrLen - 4);
      const useExtended = Math.ceil(rawLen / stdSliceSize) > 255;
      const headerSize = useExtended ? 6 : 4;
      const sliceSize = Math.max(14, maxAttrLen - headerSize);
      const totalSlices = Math.min(useExtended ? 65535 : 255, Math.ceil(rawLen / sliceSize));
      const pktId = Math.floor(Math.random() * 255) & 0xFF;

      for (let i = 0; i < totalSlices; i++) {
        const start = i * sliceSize;
        const end = Math.min(start + sliceSize, rawLen);
        const chunkHeader = useExtended
          ? String.fromCharCode(0x54, pktId, (i >> 8) & 0xFF, i & 0xFF, (totalSlices >> 8) & 0xFF, totalSlices & 0xFF)
          : String.fromCharCode(0x53, pktId, i, totalSlices);
        const chunkBase64 = btoa(chunkHeader + rawString.substring(start, end));

        try {
          const chunkPromise = device.writeCharacteristicWithResponseForService(
            NEERNETRA_SERVICE_UUID,
            WRITE_CHAR_UUID,
            chunkBase64
          );
          const timeoutPromise = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Chunk write timeout')), 600)
          );
          await Promise.race([chunkPromise, timeoutPromise]);
        } catch {
          try {
            await device.writeCharacteristicWithoutResponseForService(
              NEERNETRA_SERVICE_UUID,
              WRITE_CHAR_UUID,
              chunkBase64
            );
          } catch {}
        }

        if (i < totalSlices - 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  // ── Send a packet to a single connected peer (Write With Response + Fallbacks) ───────────
  private async sendToPeer(
    device: Device,
    type: BLEMsgType,
    payload: string,
    ttl: number = 7,
    msgId?: string,
    originSenderId?: string,
    targetId?: string
  ): Promise<boolean> {
    try {
      const sender = originSenderId || this.myDeviceId;
      const packet = encodePacket(type, sender, payload, ttl, msgId, targetId, this.myName);
      const writeTimeoutMs = type === BLEMsgType.VOICE_BURST ? 4000 : 1800;

      // Compare ACTUAL decoded byte length against negotiated ATT MTU - 3
      const mtu = Math.max(23, Number((device as any).mtu || 23));
      const maxAttrLen = Math.max(20, Math.min(509, mtu - 3));
      const approxBytes = Math.ceil((cleanBase64(packet).length * 3) / 4);
      if (approxBytes > maxAttrLen) {
        return await this.sendSlicedWriteToPeer(device, packet);
      }

      // Primary: Write with response (for standard small packets)
      try {
        const writePromise = device.writeCharacteristicWithResponseForService(
          NEERNETRA_SERVICE_UUID,
          WRITE_CHAR_UUID,
          packet
        );
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('WriteWithResponse timeout')), writeTimeoutMs)
        );
        await Promise.race([writePromise, timeoutPromise]);
        return true;
      } catch (respErr) {
        // Fallback: safe slicing
        return await this.sendSlicedWriteToPeer(device, packet);
      }
    } catch (err: any) {
      console.warn('[BLE Mesh] sendToPeer failed:', err?.message);
      return false;
    }
  }

  // ── Broadcast a packet to ALL connected peers (mesh flood) ─────────────────
  private async broadcastToAll(
    type: BLEMsgType,
    payload: string,
    ttl: number = 7,
    existingMsgId?: string,
    originSenderId?: string,
    targetId?: string
  ) {
    const sender = originSenderId || this.myDeviceId;
    const mId = existingMsgId || (Math.random().toString(36).substring(2, 10) + Date.now().toString(36).slice(-4));

    // Register msgId immediately so we never loop back our own broadcast
    this.markMessageSeen(mId);

    const packet = encodePacket(type, sender, payload, ttl, mId, targetId, this.myName);

    // 1. Send via native dual-role engine (BLE Centrals + BLE Peripherals + Wi-Fi NAN/P2P/UDP 8765)
    notifyAllCentrals(packet).catch(() => {});

    // 2. Fallback JS ble-plx writes only if native dual-role isn't active
    if (!this.nativeDualRoleActive && this.connectedDevices.size > 0) {
      const writePromises = Array.from(this.connectedDevices.values()).map((d) =>
        this.sendToPeer(d, type, payload, ttl, mId, sender, targetId).catch(() => false)
      );
      const timeoutMs = type === BLEMsgType.VOICE_BURST ? 5000 : Math.max(1800, Math.ceil(payload.length / 200) * 150);
      await Promise.race([Promise.allSettled(writePromises), new Promise((r) => setTimeout(r, timeoutMs))]);
    }
  }

  // ── Handle an incoming BLE packet ──────────────────────────────────────────
  public handleIncomingPacket(fromDeviceId: string, base64Value: string, fromNative: boolean = false) {
    if (!base64Value) return;

    let packetBase64 = base64Value;

    // Check if this is a sliced packet frame: 0x53 standard or 0x54 extended
    try {
      const raw = atob(cleanBase64(base64Value));
      const isStd = raw.length >= 4 && raw.charCodeAt(0) === 0x53;
      const isExt = raw.length >= 6 && raw.charCodeAt(0) === 0x54;
      if (isStd || isExt) {
        const pktId = raw.charCodeAt(1);
        const seq = isExt ? ((raw.charCodeAt(2) << 8) | raw.charCodeAt(3)) : raw.charCodeAt(2);
        const total = isExt ? ((raw.charCodeAt(4) << 8) | raw.charCodeAt(5)) : raw.charCodeAt(3);
        if (total > 1 && seq < total) {
          const sliceData = raw.substring(isExt ? 6 : 4);
          const sliceKey = `${isExt ? 'X' : 'S'}_${fromDeviceId}_${pktId}`;

          let buf = this.notifySlices.get(sliceKey);
          if (!buf) {
            buf = {
              total,
              chunks: new Map(),
              timer: setTimeout(() => {
                this.notifySlices.delete(sliceKey);
              }, 30000),
            };
            this.notifySlices.set(sliceKey, buf);
          }

          buf.chunks.set(seq, sliceData);

          if (buf.chunks.size >= total) {
            clearTimeout(buf.timer);
            this.notifySlices.delete(sliceKey);

            let fullBinary = '';
            for (let s = 0; s < total; s++) {
              fullBinary += buf.chunks.get(s) || '';
            }
            // Proper UTF-8 decoding from binary Latin-1 bytes (preserves emojis & Unicode names!)
            try {
              packetBase64 = decodeURIComponent(escape(fullBinary));
            } catch {
              try {
                packetBase64 = btoa(fullBinary);
              } catch {
                packetBase64 = fullBinary;
              }
            }
            console.log(`[BLE Mesh] Reassembled sliced notification from ${fromDeviceId} (${fullBinary.length}B across ${total} slices)`);
          } else {
            return;
          }
        }
      }
    } catch {}

    const packet = decodePacket(packetBase64);
    if (!packet) return;

    // 1. Exact self-echo rejection
    if (packet.senderId && this.myDeviceId && packet.senderId.toLowerCase() === this.myDeviceId.toLowerCase()) return;

    const isCriticalPkt =
      packet.type === BLEMsgType.CALL_REQUEST ||
      packet.type === BLEMsgType.CALL_ACCEPT ||
      packet.type === BLEMsgType.CALL_DECLINE ||
      packet.type === BLEMsgType.CALL_END ||
      packet.type === BLEMsgType.SOS ||
      packet.type === BLEMsgType.QUORUM_ALERT ||
      packet.type === BLEMsgType.TREMOR_REPORT ||
      packet.type === BLEMsgType.COLLAPSE_REPORT;

    // Overhearing suppression ONLY for non-critical chat/data (never cancel multi-hop relays for calls/SOS/quorum!)
    if (!isCriticalPkt && this.pendingRelays.has(packet.msgId)) {
      const pending = this.pendingRelays.get(packet.msgId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRelays.delete(packet.msgId);
      }
    }

    // 2. Dedup check (5 min / 2000 entries)
    if (this.isMessageSeen(packet.msgId)) {
      if (packet.type === BLEMsgType.HELLO && packet.senderId) {
        const existing = this.activePeers.get(packet.senderId);
        if (existing) {
          this.activePeers.set(packet.senderId, { ...existing, lastSeen: new Date() });
        }
      }
      return;
    }
    this.markMessageSeen(packet.msgId);

    // Deterministic EXACT nodeId addressing (no substring collisions!)
    const tUpper = (packet.targetId || '').toUpperCase();
    const isBroadcast = !packet.targetId || tUpper === 'BROADCAST' || tUpper === 'GROUP_CALL';

    let payloadTargetId: string | undefined;
    if (typeof packet.payload === 'string' && packet.payload.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(packet.payload);
        if (parsed.targetNodeId) payloadTargetId = String(parsed.targetNodeId);
        else if (parsed.targetId) payloadTargetId = String(parsed.targetId);
      } catch {}
    }

    const effTarget = payloadTargetId || packet.targetId || 'BROADCAST';
    const effTargetUpper = effTarget.toUpperCase();
    const isTargetingMe = Boolean(
      this.myDeviceId && (
        effTarget.toLowerCase() === this.myDeviceId.toLowerCase() ||
        (packet.targetId && packet.targetId.toLowerCase() === this.myDeviceId.toLowerCase()) ||
        effTargetUpper === 'SELF' ||
        effTargetUpper === 'ME'
      )
    );
    const isForMe = isBroadcast || isTargetingMe;

    if (isForMe || packet.type === BLEMsgType.HELLO || packet.type === BLEMsgType.TREMOR_REPORT || packet.type === BLEMsgType.COLLAPSE_REPORT || packet.type === BLEMsgType.QUORUM_ALERT) {
      switch (packet.type) {
        case BLEMsgType.HELLO:
          this.handleHello(fromDeviceId, packet.senderId, packet.payload, packet.ttl);
          break;

        case BLEMsgType.CHAT:
          this.handleChatMessage(packet.senderId, packet.payload, packet.ttl, packet.msgId);
          break;

        case BLEMsgType.SOS:
          this.handleSOSPacket(packet.senderId, packet.payload, packet.ttl, fromNative);
          break;

        case BLEMsgType.SAFE:
          this.handleSafeConfirmation(packet.senderId, packet.payload);
          break;

        case BLEMsgType.CALL_REQUEST:
          this.handleCallRequest(packet.senderId, packet.payload, packet.ttl, fromNative);
          break;

        case BLEMsgType.CALL_ACCEPT:
          this.handleCallAccept(packet.senderId, packet.payload, isTargetingMe);
          break;

        case BLEMsgType.CALL_DECLINE:
          this.handleCallDecline(packet.senderId, packet.payload, isTargetingMe);
          break;

        case BLEMsgType.CALL_END:
          this.handleCallEnd(packet.senderId, packet.payload, isTargetingMe);
          break;

        case BLEMsgType.VOICE_BURST:
          this.handleVoiceBurst(packet.senderId, packet.payload, isTargetingMe, fromNative);
          break;

        case BLEMsgType.TREMOR_REPORT:
          this.handleTremorReportPacket(packet.senderId, packet.payload);
          break;

        case BLEMsgType.COLLAPSE_REPORT:
          this.handleCollapseReportPacket(packet.senderId, packet.payload);
          break;

        case BLEMsgType.QUORUM_ALERT:
          this.handleQuorumAlertPacket(packet.payload, fromNative);
          break;

        case BLEMsgType.CACHE_DIGEST:
        case BLEMsgType.CACHE_DELTA:
        case BLEMsgType.CACHE_ACK:
          // Handled atomically by native NeerNetraNativeMeshManager DTN engine
          break;
      }
    } else {
      console.log(`[BLE Mesh] Relaying private packet ${packet.msgId} (type=${packet.type}) for ${effTarget} silently.`);
    }

    // Multi-hop relay in JS ONLY when native dual-role engine did NOT already relay it!
    if (!fromNative && !this.nativeDualRoleActive && packet.ttl > 1 && packet.type !== BLEMsgType.HELLO && packet.type !== BLEMsgType.CACHE_DIGEST && packet.type !== BLEMsgType.CACHE_DELTA && !isTargetingMe) {
      const peer = this.activePeers.get(fromDeviceId);
      const backoffDelay = isCriticalPkt ? 15 : 80;
      const relayTimer = setTimeout(() => {
        this.pendingRelays.delete(packet.msgId);
        const sender = packet.senderId || this.myDeviceId;
        const newTtl = packet.ttl - 1;
        this.connectedDevices.forEach((d) => {
          if (d.id !== fromDeviceId) {
            this.sendToPeer(d, packet.type, packet.payload, newTtl, packet.msgId, sender, packet.targetId).catch(() => false);
          }
        });
        if (peer) {
          peer.relayedPacketsCount = (peer.relayedPacketsCount || 0) + 1;
          this.activePeers.set(fromDeviceId, peer);
        }
      }, backoffDelay);
      this.pendingRelays.set(packet.msgId, { timer: relayTimer, packet });
    }
  }

  // ── Message Handlers ───────────────────────────────────────────────────────
  private handleHello(deviceId: string, senderId: string, payload: string, ttl: number = 7) {
    try {
      const info = JSON.parse(payload);
      const actualNodeId = senderId || info.id;
      // Never register our own node ID as a remote peer
      if (actualNodeId === this.myDeviceId || senderId === this.myDeviceId) {
        return;
      }
      if (actualNodeId && deviceId && isMacAddress(deviceId)) {
        this.peerNodeIdToMac.set(actualNodeId, deviceId);
        this.macToNodeId.set(deviceId, actualNodeId);
        this.activePeers.delete(deviceId);
      }

      // 1. Ingest Distance-Vector Gossip Neighbor Table if present
      const neighbors = info.neighbors || info.known_peers || info.peers;
      if (Array.isArray(neighbors) && neighbors.length > 0) {
        for (const n of neighbors) {
          const nId = String(n.peer_id || n.id || n.device_id || n.nodeId || '');
          if (!nId || nId === this.myDeviceId || isMacAddress(nId) || nId.startsWith('wifi:')) continue;
          const nHop = (n.hop_count || n.hops || 1) + 1;
          const nDist = nHop * 200;
          const existing = this.activePeers.get(nId);
          const nowMs = Date.now();
          const isFreshDirect = Boolean(existing && (existing.hopCount || 1) === 1 && existing.lastSeen && (nowMs - new Date(existing.lastSeen).getTime() < 180000));
          const shouldUpdate = !existing || (!isFreshDirect && (nHop <= (existing.hopCount || 99) || (existing.nextHop && existing.nextHop === actualNodeId) || !existing.lastSeen || (nowMs - new Date(existing.lastSeen).getTime() > 180000)));
          if (!shouldUpdate) continue;

          const rawBaseName = n.name || (existing ? existing.name : `Citizen [${String(nId).replace(/[^a-zA-Z0-9]/g, '').slice(-4)}]`);
          const cleanName = rawBaseName.replace(/\s*\(\d+\s*Hops[^\)]*\)/gi, '').trim();
          if (isMockOrFalsePeer(nId, cleanName)) continue;

          const relayedPeer: MeshPeer = {
            id: nId,
            nodeId: nId,
            name: cleanName,
            signalStrength: -75 - (nHop * 5),
            relayedPacketsCount: (n.relayedPacketsCount || 0) + 1,
            role: 'Mesh Relay Node',
            distanceMeters: nDist,
            status: n.status || 'SAFE',
            lastSeen: new Date(),
            hopCount: nHop,
            nextHop: actualNodeId || senderId,
            batteryLevel: n.battery || n.battery_level || 82,
            lat: n.lat || existing?.lat,
            lng: n.lng || existing?.lng,
          };
          this.activePeers.set(nId, relayedPeer);
          if (isMacAddress(deviceId)) {
            this.peerNodeIdToMac.set(nId, deviceId);
          }
          console.log(`[BLE Mesh] 🗺️ [GossipRouting] Registered remote neighbor ${cleanName} via ${actualNodeId} (${nHop} hops, ${nDist}m)`);
        }
        this.emitPeersUpdate();
      }

      // 2. Process the sender node itself (a direct HELLO sender is 1 hop away)
      const explicitHop = info.hop_count !== undefined ? Number(info.hop_count) : (info.hops !== undefined ? Number(info.hops) : 1);
      const hopCount = Math.max(1, explicitHop || 1);
      const isRelayed = hopCount > 1;
      const calculatedDistance = isRelayed ? (hopCount * 200) : (info.distance || 45);

      const canonicalId = actualNodeId || deviceId;
      if (!canonicalId || isMacAddress(canonicalId) || canonicalId.startsWith('wifi:')) return;
      const existing = this.activePeers.get(canonicalId) || (deviceId ? this.activePeers.get(deviceId) : undefined);
      const rawBaseName = info.name || (existing ? existing.name : `Citizen [${canonicalId.replace(/[^a-zA-Z0-9]/g, '').slice(-4)}]`);
      const cleanPeerName = rawBaseName.replace(/\s*\(\d+\s*Hops[^\)]*\)/gi, '').trim();

      if (isMockOrFalsePeer(canonicalId, cleanPeerName)) return;

      if (deviceId && actualNodeId && deviceId !== actualNodeId) {
        this.activePeers.delete(deviceId);
      }

      const updatedPeer: MeshPeer = {
        id: canonicalId,
        nodeId: actualNodeId || existing?.nodeId,
        name: cleanPeerName,
        signalStrength: existing ? existing.signalStrength : (isRelayed ? -85 : -60),
        relayedPacketsCount: existing ? existing.relayedPacketsCount : 0,
        role: isRelayed ? 'Mesh Relay Node' : 'Citizen Node',
        distanceMeters: existing?.distanceMeters && !isRelayed ? existing.distanceMeters : calculatedDistance,
        status: existing ? existing.status : 'SAFE',
        lastSeen: new Date(),
        hopCount,
        nextHop: info.next_hop || info.next_hop_mac || (isRelayed ? senderId : undefined),
        lat: info.lat || existing?.lat,
        lng: info.lng || existing?.lng,
        batteryLevel: info.battery || info.battery_level || existing?.batteryLevel || 85,
      };
      this.activePeers.set(canonicalId, updatedPeer);
      this.emitPeersUpdate();
      if (this.onPeerDiscovered) {
        this.onPeerDiscovered(updatedPeer);
      }
      console.log(`[BLE Mesh] HELLO registered from ${cleanPeerName} (${senderId}) [Hop: ${hopCount}]`);

      // Bidirectional handshake: direct 1-hop ACK reply (never flood ttl=7 on HELLO!)
      if (!info.isAck && !this.nativeDualRoleActive) {
        const replyPayload = JSON.stringify({
          name: this.myName,
          id: this.myDeviceId,
          hop_count: 1,
          isAck: true,
        });
        this.broadcastToAll(
          BLEMsgType.HELLO,
          replyPayload,
          1,
          undefined,
          this.myDeviceId,
          canonicalId
        ).catch(() => {});
      }
    } catch {}
  }

  private handleChatMessage(senderId: string, payload: string, ttl: number, msgId?: string) {
    try {
      const data = JSON.parse(payload);
      // Skip if originated by ourselves
      if (senderId === this.myDeviceId || data.senderId === this.myDeviceId) {
        return;
      }

      const now = Date.now();
      // Deduplicate: check if this message already exists in chatMessages
      const isDuplicate = this.chatMessages.some((m) => {
        if (msgId && m.id === msgId) return true;
        if (m.text === data.text && (m.senderId === senderId || m.senderName === data.senderName)) {
          const mTime = m.timestampMs || 0;
          if (now - mTime < 4000) return true;
        }
        return false;
      });
      if (isDuplicate) {
        console.log(`[BLE Mesh] Duplicate chat dropped: "${data.text}"`);
        return;
      }

      const msg: MeshChatMessage = {
        id: msgId || `msg_${now}_${senderId}`,
        senderId,
        senderName: data.senderName || `Peer_${senderId.substring(0, 6)}`,
        text: data.text,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        isMeshRelayed: ttl < 32,
        hopCount: Math.max(1, 33 - ttl),
        timestampMs: now,
      };

      this.chatMessages.push(msg);
      if (this.chatMessages.length > 100) this.chatMessages.shift();

      // Play audio chime on receiving mesh chat message
      playPttTone('incoming').catch(() => {});

      // Trigger lock-screen wake & high-priority banner notification
      showNativeChatNotification(msg.senderName, msg.text).catch(() => {});

      if (this.onMessageReceived) this.onMessageReceived(msg);
      this.messageListeners.forEach((cb) => {
        try { cb(msg); } catch {}
      });
      console.log(`[BLE Mesh] 💬 CHAT received from ${msg.senderName}: "${msg.text}" (hop ${msg.hopCount})`);
    } catch {}
  }

  private handleSOSPacket(senderId: string, payload: string, ttl: number, fromNative: boolean = false) {
    try {
      const data = JSON.parse(payload);
      console.warn(`[BLE Mesh] 🚨 SOS RECEIVED from ${senderId}! Type: ${data.sosType}`);

      const targetMac = this.peerNodeIdToMac.get(senderId);

      this.activePeers.forEach((peer, id) => {
        if (peer.id === senderId || id === targetMac || (targetMac && peer.id === targetMac)) {
          peer.status = 'SOS';
          if (data.lat && data.lng) {
            peer.lat = data.lat;
            peer.lng = data.lng;
          }
          this.activePeers.set(id, peer);
        }
      });
      this.emitPeersUpdate();

      if (this.onSOSReceived) {
        this.onSOSReceived(senderId, data.lat || 0, data.lng || 0);
      }
      this.sosListeners.forEach((cb) => {
        try { cb(senderId, data.lat || 0, data.lng || 0); } catch {}
      });

      // 3+ Phone Mesh Quorum Consensus: Ingest collapse report into edge sentinel
      if (data.sosType === 'COLLAPSE' || data.sos_type === 'COLLAPSE' || (data.notes && data.notes.includes('COLLAPSE'))) {
        try {
          const { buildingCollapseDetector } = require('./buildingCollapseDetector');
          if (buildingCollapseDetector?.handlePeerCollapseReport) {
            const sectorNodes = Math.max(3, this.getConnectedPeers().length + 1);
            buildingCollapseDetector.handlePeerCollapseReport({
              deviceId: senderId || data.deviceId || data.device_uuid || 'peer_collapse_node',
              lat: Number(data.lat || 0),
              lng: Number(data.lng || 0),
              timestamp: Date.now(),
              peakG: Number(data.peakG || data.peak_g || 4.2),
            }, sectorNodes);
          }
        } catch (e) {
          console.warn('[BLE Mesh] Failed to forward collapse report to sentinel:', e);
        }
      }

      // Native engine already wakes the screen & shows SOS alert when fromNative=true;
      // pass proper (title, body, senderIdString) types to avoid RN bridge crash!
      if (!fromNative) {
        triggerNativeSosAlert(
          data.senderName || `Citizen (${senderId.substring(0, 6)})`,
          `🚨 Critical Emergency Distress Beacon received! Lat: ${data.lat || 0}, Lng: ${data.lng || 0}`,
          String(senderId || data.deviceId || 'unknown')
        );
      }
      if (this.onSOSRelayed) {
        this.onSOSRelayed();
      }
    } catch {}
  }

  private handleSafeConfirmation(senderId: string, payload: string) {
    const targetMac = this.peerNodeIdToMac.get(senderId);
    this.activePeers.forEach((peer, id) => {
      if (peer.id === senderId || id === targetMac || (targetMac && peer.id === targetMac)) {
        peer.status = 'SAFE';
        this.activePeers.set(id, peer);
      }
    });
    this.emitPeersUpdate();
    console.log(`[BLE Mesh] SAFE confirmation from ${senderId}`);
  }

  private handleCallRequest(senderId: string, payload: string, ttl: number, fromNative: boolean = false) {
    try {
      const data = JSON.parse(payload);
      if (senderId === this.myDeviceId || (data.callerId && data.callerId === this.myDeviceId)) return;

      const tId = String(data.targetNodeId || data.targetId || 'BROADCAST');
      const isGroup = Boolean(data.isGroupCall || tId.toUpperCase() === 'GROUP_CALL' || tId.toUpperCase() === 'BROADCAST');

      if (!isGroup) {
        const isTargetedToMe = Boolean(
          this.myDeviceId && (
            tId.toLowerCase() === this.myDeviceId.toLowerCase() ||
            tId.toLowerCase() === 'self' ||
            tId.toLowerCase() === 'me'
          )
        );
        if (!isTargetedToMe) {
          console.log(`[BLE Mesh] Relaying private 1-to-1 call addressed to ${tId} silently.`);
          return;
        }
      }

      const targetMac = this.peerNodeIdToMac.get(senderId);
      const peer = (targetMac && this.activePeers.get(targetMac)) || this.activePeers.get(senderId);
      const baseCallerName = data.callerName || peer?.name || `Citizen [${senderId.slice(-4)}]`;
      const callerName = isGroup ? `🚨 GROUP: ${baseCallerName}` : baseCallerName;
      const distance = peer?.distanceMeters || this.rssiToDistance(peer?.signalStrength || -65);
      const hopCount = Math.max(1, 33 - ttl);

      this.activeCallPeerId = isGroup ? 'GROUP_CALL' : senderId;

      // Native engine already wakes the screen & launches IncomingCallActivity when fromNative=true!
      if (!fromNative) {
        wakeUpScreenAndShowCall(callerName, isGroup, senderId);
      }

      const callerInfo = {
        id: senderId,
        name: callerName,
        distance,
        hopCount,
        isGroupCall: isGroup,
      };

      DeviceEventEmitter.emit('NEERNETRA_INCOMING_CALL', {
        callerId: senderId,
        callerName,
        distance,
        hopCount,
        isGroupCall: isGroup,
        timestamp: Date.now(),
      });

      if (this.onIncomingCall) {
        try { this.onIncomingCall(callerInfo); } catch {}
      }
      this.incomingCallListeners.forEach((cb) => {
        try { cb(callerInfo); } catch {}
      });
    } catch (e) {
      console.warn('[BLE Mesh] Error parsing CALL_REQUEST:', e);
    }
  }

  private handleCallAccept(senderId: string, payload: string, isTargetingMe: boolean = false) {
    try {
      const data = JSON.parse(payload);
      if (senderId === this.myDeviceId) return;
      const tId = String(data.targetNodeId || data.targetId || '');
      const matchesMe = isTargetingMe
        || Boolean(this.myDeviceId && tId.toLowerCase() === this.myDeviceId.toLowerCase())
        || Boolean(this.activeCallPeerId && (senderId.toLowerCase() === this.activeCallPeerId.toLowerCase() || this.activeCallPeerId === 'GROUP_CALL'));
      if (tId && !matchesMe) {
        console.log(`[BLE Mesh] Ignoring CALL_ACCEPT addressed to ${tId} (not us)`);
        return;
      }
      console.log(`[BLE Mesh] 📞 CALL ACCEPTED by ${senderId}`);
      if (this.onCallAnswered) this.onCallAnswered(senderId, data.responderName);
      this.callAnsweredListeners.forEach((cb) => {
        try { cb(senderId, data.responderName); } catch {}
      });
      try {
        DeviceEventEmitter.emit('NEERNETRA_CALL_ANSWERED', { peerId: senderId, responderName: data.responderName });
      } catch {}
    } catch {}
  }

  private handleCallDecline(senderId: string, payload: string, isTargetingMe: boolean = false) {
    try {
      if (senderId === this.myDeviceId) return;
      const matchesActive = Boolean(this.activeCallPeerId && senderId.toLowerCase() === this.activeCallPeerId.toLowerCase());
      if (!isTargetingMe && !matchesActive) return;
      this.activeCallPeerId = '';
      if (this.onCallDeclined) this.onCallDeclined(senderId);
      this.callDeclinedListeners.forEach((cb) => {
        try { cb(senderId); } catch {}
      });
      try {
        DeviceEventEmitter.emit('NEERNETRA_CALL_ENDED', { peerId: senderId, reason: 'declined' });
      } catch {}
    } catch {}
  }

  private handleCallEnd(senderId: string, payload: string, isTargetingMe: boolean = false) {
    try {
      if (senderId === this.myDeviceId) return;
      const matchesActive = Boolean(this.activeCallPeerId && senderId.toLowerCase() === this.activeCallPeerId.toLowerCase());
      if (!isTargetingMe && !matchesActive && this.activeCallPeerId !== 'GROUP_CALL') return;
      this.activeCallPeerId = '';
      if (this.onCallEnded) this.onCallEnded(senderId);
      this.callEndedListeners.forEach((cb) => {
        try { cb(senderId); } catch {}
      });
      try {
        DeviceEventEmitter.emit('NEERNETRA_CALL_ENDED', { peerId: senderId, reason: 'remote_ended' });
      } catch {}
    } catch {}
  }

  private handleVoiceBurst(senderId: string, payload: string, isTargetingMe: boolean = false, fromNative: boolean = false) {
    try {
      const data = JSON.parse(payload);
      if (senderId === this.myDeviceId || (data.senderId && data.senderId === this.myDeviceId)) {
        return;
      }

      const tId = String(data.targetNodeId || data.targetId || 'BROADCAST');
      const isGroup = Boolean(data.isGroupCall || tId.toUpperCase() === 'GROUP_CALL' || tId.toUpperCase() === 'BROADCAST');

      if (!isGroup && !isTargetingMe) {
        const isDirect = Boolean(
          this.myDeviceId && (
            tId.toLowerCase() === this.myDeviceId.toLowerCase() ||
            tId.toLowerCase() === 'self' ||
            tId.toLowerCase() === 'me'
          )
        );
        if (!isDirect) {
          return;
        }
      }

      // Fast-path: Single complete voice burst
      if (data.audio && (!data.total || data.total <= 1)) {
        let fullAudio = data.audio.trim();
        if (!fullAudio.startsWith('IyFBTVI') && !fullAudio.startsWith('#!AMR')) {
          fullAudio = 'IyFBTVIK' + fullAudio;
        }
        // Native engine already played this voice burst when fromNative=true (prevents echo/double audio!)
        if (!fromNative) {
          audioStreamer.playVoice(fullAudio, true).catch(() => {});
        }

        try {
          DeviceEventEmitter.emit('NEERNETRA_VOICE_BURST', {
            senderId,
            senderName: data.senderName || senderId,
            audio: fullAudio,
            isGroupCall: isGroup,
          });
        } catch {}

        if (this.onVoiceBurstReceived) this.onVoiceBurstReceived(senderId, fullAudio);
        this.voiceBurstListeners.forEach((cb) => {
          try { cb(senderId, fullAudio); } catch {}
        });
        return;
      }

      const burstId = data.burstId || ('v_' + senderId);
      let buffer = this.voiceBuffers.get(burstId);
      if (!buffer) {
        buffer = {
          total: data.total || 1,
          chunks: new Map(),
          timer: setTimeout(() => {
            const currentBuf = this.voiceBuffers.get(burstId);
            if (currentBuf && currentBuf.chunks.size > 0) {
              let partialAudio = '';
              for (let i = 0; i < currentBuf.total; i++) {
                if (currentBuf.chunks.has(i)) partialAudio += currentBuf.chunks.get(i);
              }
              if (partialAudio.length > 0) {
                // Ensure AMR header is present
                if (!partialAudio.startsWith('IyFBTVI') && !partialAudio.startsWith('#!AMR')) {
                  partialAudio = 'IyFBTVIK' + partialAudio;
                }
                console.log(`[BLE/Wi-Fi Mesh] Reassembled timed-out burst (${partialAudio.length} chars, ${currentBuf.chunks.size}/${currentBuf.total} chunks). Playing on speaker...`);
                audioStreamer.playVoice(partialAudio, false).catch(() => {});
                try {
                  DeviceEventEmitter.emit('NEERNETRA_VOICE_BURST', {
                    senderId,
                    senderName: data.senderName || senderId,
                    audio: partialAudio,
                    isGroupCall: isGroup,
                  });
                } catch {}
                if (this.onVoiceBurstReceived) this.onVoiceBurstReceived(senderId, partialAudio);
              }
            }
            this.voiceBuffers.delete(burstId);
          }, 1200),
        };
        this.voiceBuffers.set(burstId, buffer);
      }

      buffer.chunks.set(data.seq || 0, data.audio);

      if (buffer.chunks.size >= buffer.total) {
        clearTimeout(buffer.timer);
        this.voiceBuffers.delete(burstId);

        let fullAudio = '';
        for (let i = 0; i < buffer.total; i++) {
          fullAudio += buffer.chunks.get(i) || '';
        }

        if (fullAudio.length > 0) {
          // Ensure AMR header is present
          if (!fullAudio.startsWith('IyFBTVI') && !fullAudio.startsWith('#!AMR')) {
            fullAudio = 'IyFBTVIK' + fullAudio;
          }
          console.log(`[BLE/Wi-Fi Mesh] 🔊 Full voice burst reassembled (${fullAudio.length} chars)! Playing on loudspeaker...`);
          audioStreamer.playVoice(fullAudio, true).catch((e) => console.warn('[BLE/Wi-Fi Mesh] Audio playback error:', e));

          try {
            DeviceEventEmitter.emit('NEERNETRA_VOICE_BURST', {
              senderId,
              senderName: data.senderName || senderId,
              audio: fullAudio,
              isGroupCall: isGroup,
            });
          } catch {}

          // 2. Notify any active HUD/screen
          if (this.onVoiceBurstReceived) {
            this.onVoiceBurstReceived(senderId, fullAudio);
          }
        }
      }
    } catch (e) {
      console.warn('[BLE Mesh] Voice burst handler error:', e);
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /** Send a text message to all nearby peers via mesh */
  async sendChatMessage(senderName: string, text: string, targetPeerId?: string): Promise<MeshChatMessage> {
    const now = Date.now();
    const msgId = `msg_${now}_${Math.random().toString(36).substring(2, 6)}`;
    const msg: MeshChatMessage = {
      id: msgId,
      senderId: this.myDeviceId,
      senderName: 'You',
      text,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      isMeshRelayed: false,
      hopCount: 1,
      timestampMs: now,
    };

    this.chatMessages.push(msg);
    this.markMessageSeen(msgId);

    const peer = targetPeerId ? (this.activePeers.get(targetPeerId) || Array.from(this.activePeers.values()).find((p) => p.id === targetPeerId || p.nodeId === targetPeerId)) : undefined;
    const targetNodeId = peer?.nodeId || (targetPeerId ? (this.macToNodeId.get(targetPeerId) || targetPeerId) : 'BROADCAST');

    const payload = JSON.stringify({
      senderId: this.myDeviceId,
      senderName: this.myName || 'Citizen Node',
      text,
      targetId: targetNodeId,
    });

    await this.broadcastToAll(BLEMsgType.CHAT, payload, 32, msgId, this.myDeviceId, targetNodeId);

    console.log(`[BLE Mesh] Broadcast chat "${text}" across dual-radio mesh (id=${msgId}, target=${targetNodeId}, TTL=32)`);
    return msg;
  }

  /** Send explicit long-range Wi-Fi Direct message (up to 250m) */
  async sendWifiDirectMessage(text: string, targetPeerId?: string): Promise<MeshChatMessage> {
    console.log(`[Mesh Engine] 📶 SENDING LONG-RANGE WI-FI DIRECT MESSAGE: "${text}" to ${targetPeerId || 'BROADCAST'}`);
    return this.sendChatMessage('You', text, targetPeerId);
  }

  /** Broadcast SOS beacon via BLE mesh (all hops, TTL=32) */
  async broadcastMultiHopSOS(payload: SOSPayload): Promise<{ hops: number; peersReached: number }> {
    console.warn('[BLE Mesh] Broadcasting SOS across full mesh (TTL=32)...');
    await saveSOSToOfflineQueue({ ...payload, is_mesh_relayed: true });

    const data = JSON.stringify({
      deviceId: payload.device_uuid,
      lat: payload.lat,
      lng: payload.lng,
      sosType: payload.sos_type || 'GENERAL',
      notes: payload.notes || '',
      timestamp: payload.timestamp || new Date().toISOString(),
    });

    await this.broadcastToAll(BLEMsgType.SOS, data, 40);
    return { hops: 40, peersReached: this.connectedDevices.size };
  }

  /** Compatibility method: Broadcast SOS packet over mesh (as required by UI components) */
  async broadcastPacketOverMesh(payload: SOSPayload): Promise<{ success: boolean; relayedByCount: number }> {
    const res = await this.broadcastMultiHopSOS(payload);
    return {
      success: true,
      relayedByCount: Math.max(res.peersReached, this.activePeers.size),
    };
  }

  /** Broadcast SOS alias for full cross-module compatibility */
  async broadcastSOS(payload: any): Promise<{ hops: number; peersReached: number }> {
    return this.broadcastMultiHopSOS(payload);
  }

  /** Broadcast "I AM SAFE" via mesh */
  async broadcastSafe(): Promise<void> {
    const data = JSON.stringify({ id: this.myDeviceId, timestamp: new Date().toISOString() });
    await this.broadcastToAll(BLEMsgType.SAFE, data, 5);
    console.log('[BLE Mesh] SAFE broadcast sent to all peers');
  }

  /** Initiate a BLE voice intercom call to a peer or group (TTL=16) */
  async initiateCall(targetPeerId: string, targetName?: string, isGroupCall: boolean = false): Promise<boolean> {
    const isGroup = Boolean(isGroupCall || targetPeerId === 'GROUP_CALL');
    console.log(`[BLE Mesh] Initiating ${isGroup ? '🚨 GROUP EMERGENCY CALL' : '1-to-1 call'} to: ${targetPeerId}`);

    const peer = this.activePeers.get(targetPeerId) || Array.from(this.activePeers.values()).find((p) => p.id === targetPeerId || p.nodeId === targetPeerId);
    let targetNodeId = isGroup ? 'GROUP_CALL' : (peer?.nodeId || this.macToNodeId.get(targetPeerId) || targetPeerId);
    if (peer?.nodeId && peer.nodeId.startsWith('dev_')) {
      targetNodeId = peer.nodeId;
    }
    const resolvedName = isGroup ? 'ALL NEARBY CITIZENS (GROUP CALL)' : (targetName || peer?.name || 'Citizen Node');

    // On-demand connection if target peer is not connected in this.connectedDevices
    if (!isGroup) {
      const targetBleMac = this.peerNodeIdToMac.get(targetPeerId) || (isMacAddress(targetPeerId) ? targetPeerId : (peer?.nextHop && isMacAddress(peer.nextHop) ? peer.nextHop : targetPeerId));
      const isAlreadyConnected = (targetBleMac && this.connectedDevices.has(targetBleMac)) || this.connectedDevices.has(targetPeerId);
      if (!isAlreadyConnected && targetBleMac) {
        console.log(`[BLE Mesh] 🔌 On-demand connecting to target peer ${targetBleMac} (${targetPeerId}) before call...`);
        try {
          await Promise.race([
            this.connectToPeer(targetBleMac),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Connection timeout')), 3500)),
          ]);
        } catch (err: any) {
          console.warn(`[BLE Mesh] On-demand connection attempt timed out or failed (${err?.message}); proceeding with broadcastToAll fallback`);
        }
      }
    }

    const payload = JSON.stringify({
      callerId: this.myDeviceId,
      callerName: this.myName || 'Citizen Node',
      targetId: isGroup ? 'GROUP_CALL' : targetNodeId,
      targetNodeId,
      targetName: resolvedName,
      isGroupCall: isGroup,
      timestamp: Date.now(),
    });

    const hops = peer?.hopCount || 1;
    const callInfo = {
      id: isGroup ? 'GROUP_CALL' : targetPeerId,
      name: resolvedName,
      distance: peer?.distanceMeters || (hops >= 2 ? hops * 200 : (peer?.signalStrength ? this.rssiToDistance(peer.signalStrength) : 50)),
      hopCount: hops,
      isGroupCall: isGroup,
      status: 'CALLING',
    };
    this.activeCallPeerId = isGroup ? 'GROUP_CALL' : targetNodeId;
    if (this.onOutgoingCall) {
      try { this.onOutgoingCall(callInfo); } catch {}
    }
    this.outgoingCallListeners.forEach((cb) => {
      try { cb(callInfo); } catch {}
    });
    try {
      DeviceEventEmitter.emit('NEERNETRA_OUTGOING_CALL', callInfo);
    } catch {}

    await this.broadcastToAll(BLEMsgType.CALL_REQUEST, payload, 32, undefined, this.myDeviceId, targetNodeId);
    return true;
  }

  /** Initiate a Broadcast Group Emergency Call to ALL nearby nodes */
  async initiateGroupCall(callerName?: string): Promise<boolean> {
    console.log('[BLE Mesh] 🚨 INITIATING GROUP EMERGENCY CALL TO ALL NEARBY CITIZENS!');
    return this.initiateCall('GROUP_CALL', callerName || 'ALL NEARBY CITIZENS', true);
  }

  /** Initiate an explicit long-range Wi-Fi Direct / Local Hotspot call (up to 250m) */
  async initiateWifiDirectCall(targetPeerId: string, targetName?: string): Promise<boolean> {
    console.log(`[Mesh Engine] 📶 INITIATING LONG-RANGE WI-FI DIRECT CALL to ${targetPeerId} (${targetName || 'Citizen'})`);
    const isGroup = Boolean(targetPeerId === 'GROUP_CALL');
    return this.initiateCall(targetPeerId, targetName, isGroup);
  }

  /** Accept an incoming call (TTL=16) */
  async acceptCall(callerId: string): Promise<void> {
    console.log(`[BLE Mesh] Accepting call from: ${callerId}`);
    this.activeCallPeerId = callerId;
    markCallAnsweredNative().catch(() => {});
    cancelAllVibrations().catch(() => {});
    const peer = this.activePeers.get(callerId) || Array.from(this.activePeers.values()).find((p) => p.id === callerId || p.nodeId === callerId);
    let targetNodeId = peer?.nodeId || this.macToNodeId.get(callerId) || callerId;
    if (peer?.nodeId && peer.nodeId.startsWith('dev_')) {
      targetNodeId = peer.nodeId;
    }

    const payload = JSON.stringify({
      responderId: this.myDeviceId,
      responderName: this.myName || 'Citizen Node',
      targetId: callerId,
      targetNodeId,
      status: 'ACCEPTED',
      timestamp: Date.now(),
    });
    this.broadcastToAll(BLEMsgType.CALL_ACCEPT, payload, 32, undefined, this.myDeviceId, targetNodeId).catch(() => {});
  }

  /** Decline an incoming call (TTL=16) */
  async declineCall(callerId: string): Promise<void> {
    console.log(`[BLE Mesh] Declining call from: ${callerId}`);
    cancelAllVibrations().catch(() => {});
    const peer = this.activePeers.get(callerId) || Array.from(this.activePeers.values()).find((p) => p.id === callerId || p.nodeId === callerId);
    let targetNodeId = peer?.nodeId || this.macToNodeId.get(callerId) || callerId;
    if (peer?.nodeId && peer.nodeId.startsWith('dev_')) {
      targetNodeId = peer.nodeId;
    }

    const payload = JSON.stringify({
      responderId: this.myDeviceId,
      targetId: callerId,
      targetNodeId,
      status: 'DECLINED',
      timestamp: Date.now(),
    });
    // Dismiss the IncomingCallActivity immediately on THIS device in 0ms
    dismissIncomingCall().catch(() => {});
    this.broadcastToAll(BLEMsgType.CALL_DECLINE, payload, 32, undefined, this.myDeviceId, targetNodeId).catch(() => {});
  }

  /** Terminate an ongoing call (TTL=16) */
  async endCall(peerId: string): Promise<void> {
    console.log(`[BLE Mesh] Ending call with: ${peerId}`);
    cancelAllVibrations().catch(() => {});
    const peer = this.activePeers.get(peerId) || Array.from(this.activePeers.values()).find((p) => p.id === peerId || p.nodeId === peerId);
    let targetNodeId = peer?.nodeId || this.macToNodeId.get(peerId) || peerId;
    if (peer?.nodeId && peer.nodeId.startsWith('dev_')) {
      targetNodeId = peer.nodeId;
    }

    const payload = JSON.stringify({
      senderId: this.myDeviceId,
      targetId: peerId,
      targetNodeId,
      status: 'ENDED',
      timestamp: Date.now(),
    });
    // Dismiss IncomingCallActivity on THIS device immediately (0ms)
    dismissIncomingCall().catch(() => {});
    this.broadcastToAll(BLEMsgType.CALL_END, payload, 32, undefined, this.myDeviceId, targetNodeId).catch(() => {});
    try {
      DeviceEventEmitter.emit('NEERNETRA_CALL_ENDED', { peerId, reason: 'user_ended' });
    } catch {}
  }

  /** Send real compressed microphone audio burst across dual-radio (Wi-Fi Direct 250m + BLE Mesh 50m) */
  async sendVoiceBurst(targetPeerId: string, base64Audio: string, isGroupCall: boolean = false): Promise<void> {
    if (!base64Audio || base64Audio.trim().length === 0) return;

    let safeAudio = base64Audio.trim();
    if (!safeAudio.startsWith('IyFBTVI') && !safeAudio.startsWith('#!AMR')) {
      safeAudio = 'IyFBTVIK' + safeAudio;
    }

    const isGroup = Boolean(isGroupCall || targetPeerId === 'GROUP_CALL' || targetPeerId === 'BROADCAST');
    const peer = this.activePeers.get(targetPeerId) || Array.from(this.activePeers.values()).find((p) => p.id === targetPeerId || p.nodeId === targetPeerId);
    let targetNodeId = isGroup ? 'GROUP_CALL' : (peer?.nodeId || this.macToNodeId.get(targetPeerId) || targetPeerId);
    if (peer?.nodeId && peer.nodeId.startsWith('dev_')) {
      targetNodeId = peer.nodeId;
    }

    const payload = JSON.stringify({
      audio: safeAudio,
      senderId: this.myDeviceId,
      senderName: this.myName,
      targetId: isGroup ? 'GROUP_CALL' : targetNodeId,
      targetNodeId,
      targetName: peer?.name,
      isGroupCall: isGroup,
      timestamp: Date.now(),
    });

    console.log(`[Dual Radio Mesh] 🎙️ Transmitting voice burst (${safeAudio.length} chars, TTL=24) to ${isGroup ? '🚨 ALL NODES (GROUP)' : (peer?.name || targetPeerId)}`);

    // Broadcast across all transports (notifyAllCentrals dispatches over Wi-Fi UDP 8765 + BLE GATT Server, plus sendToPeer for BLE GATT Client)
    await this.broadcastToAll(BLEMsgType.VOICE_BURST, payload, 24, undefined, this.myDeviceId, targetNodeId);
  }

  private handleTremorReportPacket(senderId: string, payload: string) {
    try {
      const data = JSON.parse(payload);
      DeviceEventEmitter.emit('NEERNETRA_TREMOR_REPORT', { senderId, ...data });
    } catch {}
  }

  private handleCollapseReportPacket(senderId: string, payload: string) {
    try {
      const data = JSON.parse(payload);
      const { buildingCollapseDetector } = require('./buildingCollapseDetector');
      if (buildingCollapseDetector?.handlePeerCollapseReport) {
        const sectorNodes = Math.max(3, Number(data.activeNodes || this.getConnectedPeers().length + 1));
        buildingCollapseDetector.handlePeerCollapseReport({
          deviceId: senderId,
          lat: Number(data.lat || 0),
          lng: Number(data.lng || 0),
          timestamp: Date.now(),
          peakG: Number(data.peakG || 4.5),
        }, sectorNodes);
      }
    } catch {}
  }

  private handleQuorumAlertPacket(payload: string, fromNative: boolean = false) {
    try {
      const data = JSON.parse(payload);
      DeviceEventEmitter.emit('NEERNETRA_QUORUM_ALERT', data);
      if (!fromNative) {
        wakeUpScreenAndShowCall(data.title || `${data.alertType} CONFIRMED`, true, `QUORUM_${data.sectorId || 'SECTOR'}`).catch(() => {});
      }
    } catch {}
  }

  public async broadcastTremorReport(deltaG: number, durationMs: number, sectorId: string = '', activeNodes: number = 0, simulate: boolean = false, forceQuorum: boolean = false): Promise<string> {
    if (Platform.OS === 'android') {
      return await reportNativeTremor(deltaG, durationMs, sectorId, activeNodes, simulate, forceQuorum);
    }
    const payload = JSON.stringify({ deltaG, durationMs, sectorId, activeNodes: Math.max(3, activeNodes || this.getConnectedPeers().length + 1), simulated: simulate, timestamp: Date.now() });
    await this.broadcastToAll(BLEMsgType.TREMOR_REPORT, payload, 16);
    return forceQuorum ? 'CONFIRMED' : 'PENDING';
  }

  public async broadcastCollapseReport(peakG: number, freeFallMs: number, sectorId: string = '', activeNodes: number = 0, simulate: boolean = false, forceQuorum: boolean = false): Promise<string> {
    if (Platform.OS === 'android') {
      return await reportNativeCollapse(peakG, freeFallMs, sectorId, activeNodes, simulate, forceQuorum);
    }
    const payload = JSON.stringify({ peakG, freeFallMs, sectorId, activeNodes: Math.max(3, activeNodes || this.getConnectedPeers().length + 1), simulated: simulate, timestamp: Date.now() });
    await this.broadcastToAll(BLEMsgType.COLLAPSE_REPORT, payload, 24);
    return forceQuorum ? 'CONFIRMED' : 'PENDING';
  }

  public async broadcastQuorumAlert(
    alertType: 'LANDSLIDE' | 'COLLAPSE',
    lat: number,
    lng: number,
    radiusM: number,
    sectorId: string,
    affectedCount: number,
    totalNodes: number,
    threshold: number,
    title: string,
    message: string
  ): Promise<void> {
    if (Platform.OS === 'android') {
      await broadcastNativeQuorumAlert(alertType, lat, lng, radiusM, sectorId, affectedCount, totalNodes, threshold, title, message);
      return;
    }
    const payload = JSON.stringify({ alertType, lat, lng, radiusM, sectorId, affectedCount, totalNodes, quorumThreshold: threshold, title, message, timestamp: Date.now() });
    await this.broadcastToAll(BLEMsgType.QUORUM_ALERT, payload, 32);
  }

  /** Get device's own mesh ID */
  getMyDeviceId(): string {
    return this.myDeviceId;
  }

  /** Get all currently discovered/connected peers (strictly genuine devices, deduplicated by canonical ID) */
  getConnectedPeers(): MeshPeer[] {
    const seen = new Set<string>();
    const result: MeshPeer[] = [];
    const nowMs = Date.now();
    for (const [key, p] of this.activePeers.entries()) {
      if (!p || !p.id) continue;
      if (key.startsWith('wifi:') || p.id.startsWith('wifi:') || isMacAddress(key) || isMacAddress(p.id)) continue;
      if (isMockOrFalsePeer(p.id, p.name)) continue;
      if (seen.has(p.id)) continue;

      const lastSeenTime = p.lastSeen ? new Date(p.lastSeen).getTime() : 0;
      const ageMs = nowMs - lastSeenTime;

      // 10-minute multi-tier retention: purge if older than 10 minutes (600,000 ms)
      if (ageMs > 600000) {
        this.activePeers.delete(key);
        this.peerNodeIdToMac.delete(p.id);
        continue;
      }

      // Multi-tier status update
      if (p.status !== 'SOS') {
        if (ageMs <= 30000) {
          p.status = 'SAFE'; // ACTIVE (<30s)
        } else if (ageMs <= 300000) {
          p.status = 'IDLE'; // IDLE (30s-300s, retained in UI and directly callable)
        } else {
          p.status = 'PREVIOUSLY_SEEN'; // OFFLINE / PREVIOUSLY_SEEN (>300s)
        }
      }

      seen.add(p.id);
      result.push(p);
    }
    return result;
  }

  getActivePeersCount(): number {
    return this.getConnectedPeers().length;
  }

  getMeshChatMessages(): MeshChatMessage[] {
    return [...this.chatMessages];
  }

  /** Stop mesh and cleanup */
  destroy() {
    this.stopScanning();
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.gossipTimer) {
      clearInterval(this.gossipTimer);
      this.gossipTimer = null;
    }
    if (this.wifiBeaconTimer) {
      clearInterval(this.wifiBeaconTimer);
      this.wifiBeaconTimer = null;
    }
    this.connectedDevices.forEach((d) => d.cancelConnection().catch(() => {}));
    this.connectedDevices.clear();
    this.activePeers.clear();
    this.manager?.destroy();
  }

  // ── Helpers ────────────────────────────────────────────────────────────────
  private rssiToDistance(rssi: number): number {
    const n = 2;
    const A = -59;
    const d = Math.pow(10, (A - rssi) / (10 * n));
    return Math.round(Math.min(d, 9999));
  }

  private emitPeersUpdate() {
    const list = this.getConnectedPeers();
    if (this.onPeersChanged) {
      try {
        this.onPeersChanged(list);
      } catch {}
    }
    this.peersListeners.forEach((cb) => {
      try {
        cb(list);
      } catch {}
    });
    this.schedulePersistPeers();
  }
}

// ─── Singleton Export ─────────────────────────────────────────────────────────
export const bleEngine = new NeerNetraBLEMesh();
export const meshEngine = bleEngine;
export const meshManager = bleEngine;
