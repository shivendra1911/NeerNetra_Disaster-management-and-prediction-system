import React, {useState, useEffect, useMemo, useRef} from 'react';
import {View, Text, Pressable, Alert, StyleSheet} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {WebView} from 'react-native-webview';
import * as Location from 'expo-location';
import type {LocationSyncPayload, MeshPeer} from '../types';
import {LEAFLET_JS, LEAFLET_CSS} from '../services/leafletBundle';
import {currentMapPins, shareMapPin, SharedPin} from '../services/gattServerBridge';
import {
  saveNetwork,
  cachedNetwork,
  saveOfflineTiles,
  cachedTileMeta,
  OfflineTileMeta,
  OFFLINE_TILE_ROOT_URI,
} from '../services/offlineMapManager';
import {Point, Network, walk, valid} from '../services/walkingGraph';

interface MapScreenProps {
  lastLocation: LocationSyncPayload | null;
  peers: MeshPeer[];
  isRedZone: boolean;
  networkMode?: 'ONLINE' | 'BLE_MESH' | 'OFFLINE_QUEUED';
  onBack?: () => void;
  targetHavenCoords?: {lat: number; lng: number} | null;
}

type MapLayerMode = 'topo' | 'street' | 'sat' | 'offline';
const MapView = WebView as React.ComponentType<any>;

function buildMapHtml(tileRootUri: string, initialOffline: boolean) {
  const safeRoot = JSON.stringify(tileRootUri);
  const startMode = JSON.stringify(initialOffline ? 'offline' : 'topo');
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>${LEAFLET_CSS}
html,body{height:100%;width:100%;margin:0;padding:0;overflow:hidden;background:#e2e8f0;}
#map{position:absolute;top:0;left:0;right:0;bottom:0;background:#e2e8f0;}
.leaflet-tooltip{font:700 11px -apple-system,sans-serif;border:none;border-radius:8px;box-shadow:0 2px 8px rgba(15,23,42,.18);padding:3px 7px;color:#0f172a;}
.leaflet-control-zoom{border:none!important;box-shadow:0 4px 14px rgba(15,23,42,.18)!important;border-radius:12px!important;overflow:hidden;margin:62px 12px 0 0!important;}
.leaflet-control-zoom a{width:34px!important;height:34px!important;line-height:34px!important;color:#0f172a!important;font-weight:700!important;}
.leaflet-control-attribution{font-size:9px!important;background:rgba(255,255,255,.78)!important;border-radius:6px!important;padding:2px 6px!important;margin:62px 0 0 12px!important;box-shadow:0 1px 4px rgba(15,23,42,.1)!important;}
.nn-grid-tile{box-sizing:border-box;border-right:1px solid rgba(15,23,42,0.06);border-bottom:1px solid rgba(15,23,42,0.06);background:#edf2f7;}
@keyframes nnPulse{0%{transform:scale(0.8);opacity:.65}70%{transform:scale(2.1);opacity:0}100%{opacity:0}}
.nn-me-wrap{position:relative;width:18px;height:18px;}
.nn-me-pulse{position:absolute;inset:0;border-radius:999px;background:#2563eb;animation:nnPulse 2.2s infinite ease-out;}
.nn-me-dot{position:absolute;inset:2px;border-radius:999px;background:#2563eb;border:2.5px solid #fff;box-shadow:0 2px 6px rgba(37,99,235,.45);}
</style></head><body><div id="map"></div>
<script>${LEAFLET_JS}</script>
<script>
const send = p => { try { window.ReactNativeWebView.postMessage(JSON.stringify(p)); } catch(e){} };
const TILE_ROOT = ${safeRoot};
let mode = ${startMode};
let centered = false;
let missingLocalWarned = false;
window.onerror = msg => send({err: String(msg)});

const map = L.map('map', {preferCanvas: true, zoomControl: false, maxZoom: 18, minZoom: 3}).setView([22.5, 78.9], 5);
L.control.zoom({position: 'topright'}).addTo(map);
map.attributionControl.setPrefix(false);
map.attributionControl.setPosition('topleft');
map.attributionControl.addAttribution('© Esri · OSM');

const ONLINE_URLS = {
  topo: (z,x,y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/' + z + '/' + y + '/' + x,
  street: (z,x,y) => 'https://tile.openstreetmap.org/' + z + '/' + x + '/' + y + '.png',
  sat: (z,x,y) => 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/' + z + '/' + y + '/' + x,
};

function makeSmartLayer() {
  const SmartLayer = L.TileLayer.extend({
    createTile: function(coords, done) {
      const wrap = document.createElement('div');
      wrap.style.width = '256px';
      wrap.style.height = '256px';
      const tile = document.createElement('img');
      tile.alt = '';
      tile.setAttribute('role', 'presentation');
      tile.style.width = '256px';
      tile.style.height = '256px';
      tile.style.display = 'block';
      wrap.appendChild(tile);
      const {z, x, y} = coords;

      const chain = [];
      if (mode === 'offline') {
        chain.push(TILE_ROOT + '/' + z + '/' + x + '/' + y + '.png');
        chain.push('file:///android_asset/map_tiles/' + z + '/' + x + '/' + y + '.png');
      } else {
        chain.push(ONLINE_URLS[mode](z, x, y));
        if (mode !== 'street') chain.push(ONLINE_URLS.street(z, x, y));
        chain.push(TILE_ROOT + '/' + z + '/' + x + '/' + y + '.png');
        chain.push('file:///android_asset/map_tiles/' + z + '/' + x + '/' + y + '.png');
      }

      let idx = 0;
      const tryNext = () => {
        if (idx >= chain.length) {
          if (mode === 'offline' && !missingLocalWarned) {
            missingLocalWarned = true;
            send({missingOffline: true});
          }
          tile.style.display = 'none';
          wrap.className = 'nn-grid-tile';
          done(null, wrap);
          return;
        }
        tile.src = chain[idx++];
      };
      tile.onload = () => done(null, wrap);
      tile.onerror = tryNext;
      tryNext();
      return wrap;
    }
  });
  return new SmartLayer('', {maxNativeZoom: 15, maxZoom: 18, minZoom: 3, updateWhenIdle: true});
}

let tileLayer = makeSmartLayer().addTo(map);
function setLayer(nextMode) {
  mode = nextMode;
  missingLocalWarned = false;
  if (tileLayer) map.removeLayer(tileLayer);
  tileLayer = makeSmartLayer().addTo(map);
  if (tileLayer.bringToBack) tileLayer.bringToBack();
}

const roads = L.layerGroup().addTo(map);
const markers = L.layerGroup().addTo(map);
const xy = p => [p.lat, p.lng];

function dot(p, color, label, click, permanent=false) {
  const el = document.createElement('span');
  el.textContent = label;
  const q = L.circleMarker(xy(p), {radius: 7, color: '#fff', weight: 2.5, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false})
    .bindTooltip(el, {permanent, direction: 'top', offset: [0, -6]}).addTo(markers);
  if (click) q.on('click', () => send({tap: {lat: p.lat, lng: p.lng}}));
}

function receive(event) {
  let d;
  try { d = JSON.parse(event.data); } catch(e) { return; }
  if (d.layer && d.layer !== mode) setLayer(d.layer);
  if (d.reloadTiles) setLayer(mode);
  if (d.focus) { map.setView(xy(d.focus), 15); centered = true; return; }
  if (d.roads) {
    roads.clearLayers();
    L.polyline(d.roads, {weight: 2.5, color: '#0f766e', opacity: 0.5, interactive: false}).addTo(roads);
    return;
  }
  if ('pins' in d || 'me' in d || 'line' in d) {
    markers.clearLayers();
    if (d.me && !centered) { map.setView(xy(d.me), 15); centered = true; }
    (d.blocks || []).forEach(p => L.circle(xy(p), {color: '#e11d48', fillColor: '#e11d48', fillOpacity: 0.16, weight: 2, dashArray: '5,5', radius: 50, interactive: false}).addTo(markers));
    if ((d.line || []).length) {
      L.polyline(d.line.map(xy), {color: '#fff', weight: 8, opacity: 0.9, interactive: false}).addTo(markers);
      L.polyline(d.line.map(xy), {color: '#0284c7', weight: 5, interactive: false}).addTo(markers);
    }
    if (d.me) {
      if (d.me.acc) L.circle(xy(d.me), {radius: d.me.acc, color: '#2563eb', weight: 1, fillOpacity: 0.08, interactive: false}).addTo(markers);
      const icon = L.divIcon({className: '', html: '<div class="nn-me-wrap"><div class="nn-me-pulse"></div><div class="nn-me-dot"></div></div>', iconSize: [18, 18], iconAnchor: [9, 9]});
      L.marker(xy(d.me), {icon, interactive: false}).addTo(markers);
    }
    (d.assembly || []).forEach(p => dot(p, '#d97706', 'Assembly', true, false));
    (d.pins || []).forEach(p => dot(p, p.sos ? '#dc2626' : '#0f766e', (p.sos ? 'SOS · ' : '') + (p.name || p.id).slice(0, 18), true, true));
    if (d.dest) dot(d.dest, '#7c3aed', 'Goal', false, true);
  }
}

document.addEventListener('message', receive);
window.addEventListener('message', receive);
map.on('click', e => send({tap: e.latlng}));
setTimeout(() => { map.invalidateSize(); send({ready: true}); }, 80);
</script></body></html>`;
}

type Fix = Point & {at: number; acc?: number | null};

export const MapScreen: React.FC<MapScreenProps> = ({
  lastLocation,
  peers,
  isRedZone,
  networkMode,
  onBack,
  targetHavenCoords,
}) => {
  const insets = useSafeAreaInsets();
  const web = useRef<WebView>(null);
  const initialOfflineRef = useRef(networkMode === 'OFFLINE_QUEUED');
  const [layer, setLayer] = useState<MapLayerMode>(initialOfflineRef.current ? 'offline' : 'topo');
  const [ready, setReady] = useState(false);
  const [watch, setWatch] = useState<Fix | null>(null);
  const [pins, setPins] = useState<SharedPin[]>([]);
  const [net, setNet] = useState<Network | null>(null);
  const [tileMeta, setTileMeta] = useState<OfflineTileMeta | null>(null);
  const [missingOfflineTiles, setMissingOfflineTiles] = useState(false);
  const [dest, setDest] = useState<Point | null>(targetHavenCoords || null);
  const [blocks, setBlocks] = useState<Point[]>([]);
  const [block, setBlock] = useState(false);
  const [now, tick] = useState(Date.now);
  const [busyLabel, setBusyLabel] = useState('');

  const source = useMemo(
    () => ({baseUrl: 'file:///android_asset/', html: buildMapHtml(OFFLINE_TILE_ROOT_URI, initialOfflineRef.current)}),
    []
  );

  useEffect(() => {
    let active = true;
    let sub: Location.LocationSubscription | undefined;
    const refresh = () => {
      tick(Date.now());
      currentMapPins()
        .then((list) => {
          if (active) setPins(list.filter((p) => valid(p) && Date.now() - p.at < 300000));
        })
        .catch(() => {
          if (active) setPins([]);
        });
    };
    refresh();
    const timer = setInterval(refresh, 4000);
    cachedNetwork().then((n) => {
      if (active) setNet((old) => old || n);
    });
    cachedTileMeta().then((m) => {
      if (active) setTileMeta(m);
    });
    (async () => {
      if (!(await Location.requestForegroundPermissionsAsync()).granted || !active) return;
      sub = await Location.watchPositionAsync(
        {accuracy: Location.Accuracy.High, timeInterval: 5000, distanceInterval: 0},
        (loc) => {
          if (active && !loc.mocked) {
            setWatch({
              lat: loc.coords.latitude,
              lng: loc.coords.longitude,
              at: loc.timestamp,
              acc: loc.coords.accuracy,
            });
          }
        }
      );
      if (!active) sub.remove();
    })().catch(() => {});
    return () => {
      active = false;
      sub?.remove();
      clearInterval(timer);
    };
  }, []);

  const fix = useMemo(() => {
    const p = lastLocation && {
      lat: lastLocation.lat,
      lng: lastLocation.lng,
      at: Date.parse(lastLocation.last_synced_at),
      acc: lastLocation.accuracy,
    };
    return valid(p) && Number.isFinite(p.at) && (!watch || p.at > watch.at) ? p : watch;
  }, [watch, lastLocation]);

  const me = valid(fix) && now - fix.at < 90000 && now - fix.at >= -10000 ? fix : null;
  const precise = !!me && me.acc != null && me.acc > 0 && me.acc <= 50;
  const route = useMemo(
    () => (me && precise && net && dest ? walk(net, me, dest, blocks) : null),
    [me, precise, net, dest, blocks]
  );

  const post = (data: object) => web.current?.postMessage(JSON.stringify(data));

  useEffect(() => {
    if (ready) {
      setMissingOfflineTiles(false);
      post({layer});
    }
  }, [ready, layer]);

  useEffect(() => {
    if (ready && net) post({roads: net.edges.map(([u, v]) => [net.nodes[u], net.nodes[v]].map((p) => [p.lat, p.lng]))});
  }, [ready, net]);

  useEffect(() => {
    if (ready) post({me, pins, dest, blocks, assembly: net?.assembly || [], line: route?.line || []});
  }, [ready, me, pins, dest, blocks, net, route]);

  const downloadPack = () => {
    if (!me || busyLabel) {
      if (!me) Alert.alert('Waiting for GPS', 'Try again once your location loads.');
      return;
    }
    setBusyLabel('Saving…');
    (async () => {
      try {
        const tileRes = await saveOfflineTiles(me, (d, t) => setBusyLabel(`${d}/${t}`));
        if (tileRes.meta) setTileMeta(tileRes.meta);
        try {
          const n = await saveNetwork(me);
          setNet(n);
        } catch {}
        setMissingOfflineTiles(false);
        if (ready) post({reloadTiles: true});
        Alert.alert('Saved', `${tileRes.saved} map tiles ready offline.`);
      } catch {
        Alert.alert('Download failed', 'Check internet and try again.');
      } finally {
        setBusyLabel('');
      }
    })();
  };

  const share = async () => {
    if (!me || !precise) return Alert.alert('GPS improving', 'Wait a moment for better accuracy.');
    try {
      const n = await shareMapPin(me.lat, me.lng);
      Alert.alert(n ? 'Shared' : 'No nearby phones');
    } catch {
      Alert.alert('Unavailable');
    }
  };

  const summary = route?.line?.length
    ? route.message.split('.')[0]
    : block
    ? 'Tap map to block'
    : `${tileMeta ? `${tileMeta.count} tiles` : 'Online'} · ${pins.length} pins · ${peers.length} nearby`;

  return (
    <View style={s.root}>
      {/* Full-bleed Map */}
      <MapView
        ref={web}
        style={StyleSheet.absoluteFill}
        source={source}
        originWhitelist={['*']}
        javaScriptEnabled
        domStorageEnabled
        mixedContentMode="compatibility"
        allowFileAccess
        allowFileAccessFromFileURLs
        allowUniversalAccessFromFileURLs={false}
        onShouldStartLoadWithRequest={(r: {url: string}) =>
          r.url.startsWith('file:///android_asset/') || r.url === 'about:blank'
        }
        onLoadStart={() => setReady(false)}
        onMessage={(ev: {nativeEvent: {data: string}}) => {
          try {
            const p = JSON.parse(ev.nativeEvent.data);
            if (p.ready) setReady(true);
            if (p.missingOffline) setMissingOfflineTiles(true);
            if (valid(p.tap)) {
              if (block) {
                setBlocks((old) => [...old, p.tap]);
                setBlock(false);
              } else {
                setDest(p.tap);
              }
            }
          } catch {}
        }}
      />

      {/* Floating Top Layer Switcher + Status */}
      <View style={s.topFloat}>
        <View style={s.layerPillRow}>
          {(['topo', 'street', 'sat', 'offline'] as MapLayerMode[]).map((m) => (
            <Pressable
              key={m}
              onPress={() => setLayer(m)}
              style={[s.layerPill, layer === m && s.layerPillActive]}
            >
              <Text style={[s.layerText, layer === m && s.layerTextActive]}>
                {m === 'topo' ? 'Terrain' : m === 'street' ? 'Street' : m === 'sat' ? 'Satellite' : 'Offline'}
              </Text>
            </Pressable>
          ))}
        </View>
        {layer === 'offline' && missingOfflineTiles && (
          <View style={s.warnChip}>
            <Text style={s.warnText}>Not saved here yet</Text>
          </View>
        )}
        {isRedZone && (
          <View style={[s.warnChip, {backgroundColor: '#fef2f2', borderColor: '#fca5a5'}]}>
            <Text style={[s.warnText, {color: '#b91c1c'}]}>Risk zone</Text>
          </View>
        )}
      </View>

      {/* Clean Floating Bottom Action Card */}
      <View style={[s.bottomCard, {marginBottom: Math.max(insets.bottom, 12)}]}>
        <View style={s.statusRow}>
          <Text style={s.statusTitle} numberOfLines={1}>{summary}</Text>
          <Text style={s.gpsBadge}>{me?.acc ? `±${Math.round(me.acc)}m` : 'GPS…'}</Text>
        </View>

        <View style={s.btnRow}>
          <Pressable onPress={downloadPack} style={[s.actionBtn, s.primaryBtn]}>
            <Text style={s.primaryText}>{busyLabel || (tileMeta ? 'Update Map' : 'Save Map')}</Text>
          </Pressable>
          <Pressable onPress={() => me && post({focus: me})} style={s.actionBtn}>
            <Text style={s.actionText}>Locate</Text>
          </Pressable>
          <Pressable onPress={share} style={s.actionBtn}>
            <Text style={s.actionText}>Share</Text>
          </Pressable>
          <Pressable onPress={() => setBlock(!block)} style={[s.actionBtn, block && s.dangerBtn]}>
            <Text style={[s.actionText, block && {color: '#fff'}]}>{block ? 'Cancel' : 'Block'}</Text>
          </Pressable>
        </View>

        {(blocks.length > 0 || dest) && (
          <View style={s.subRow}>
            {blocks.length > 0 && (
              <Pressable onPress={() => setBlocks((old) => old.slice(0, -1))}>
                <Text style={s.subLink}>Undo block</Text>
              </Pressable>
            )}
            {dest && (
              <Pressable onPress={() => setDest(null)}>
                <Text style={s.subLink}>Clear route</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  );
};

export default MapScreen;

const s = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#e2e8f0'},
  topFloat: {position: 'absolute', top: 10, left: 10, right: 10, alignItems: 'center', gap: 6},
  layerPillRow: {
    flexDirection: 'row',
    backgroundColor: 'rgba(255,255,255,0.94)',
    padding: 4,
    borderRadius: 999,
    gap: 2,
    shadowColor: '#0f172a',
    shadowOpacity: 0.14,
    shadowRadius: 10,
    shadowOffset: {width: 0, height: 3},
    elevation: 4,
  },
  layerPill: {paddingVertical: 6, paddingHorizontal: 13, borderRadius: 999},
  layerPillActive: {backgroundColor: '#0f172a'},
  layerText: {fontSize: 12, fontWeight: '700', color: '#475569'},
  layerTextActive: {color: '#fff'},
  warnChip: {
    backgroundColor: '#fef3c7',
    borderWidth: 1,
    borderColor: '#fcd34d',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 999,
  },
  warnText: {fontSize: 11, fontWeight: '700', color: '#92400e'},
  bottomCard: {
    position: 'absolute',
    left: 10,
    right: 10,
    bottom: 0,
    backgroundColor: 'rgba(255,255,255,0.96)',
    borderRadius: 18,
    padding: 12,
    gap: 9,
    shadowColor: '#0f172a',
    shadowOpacity: 0.16,
    shadowRadius: 14,
    shadowOffset: {width: 0, height: 4},
    elevation: 6,
  },
  statusRow: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8},
  statusTitle: {fontSize: 13.5, fontWeight: '800', color: '#0f172a', flex: 1},
  gpsBadge: {fontSize: 11, fontWeight: '700', color: '#0f766e', backgroundColor: '#ccfbf1', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999},
  btnRow: {flexDirection: 'row', gap: 6},
  actionBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 11,
    backgroundColor: '#f1f5f9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {flex: 1.35, backgroundColor: '#0f172a'},
  dangerBtn: {backgroundColor: '#dc2626'},
  actionText: {fontSize: 12, fontWeight: '700', color: '#0f172a'},
  primaryText: {fontSize: 12, fontWeight: '700', color: '#fff'},
  subRow: {flexDirection: 'row', gap: 16, paddingHorizontal: 2},
  subLink: {fontSize: 12, fontWeight: '700', color: '#0f766e'},
});
