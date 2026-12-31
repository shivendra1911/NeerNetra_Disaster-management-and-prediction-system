import React, {useState, useEffect, useMemo, useRef} from 'react';
import {View, Text, Pressable, ScrollView, Alert, StyleSheet} from 'react-native';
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

// react-native-webview's platform prop intersection resolves to never in this Expo version.
const MapView = WebView as React.ComponentType<any>;

function buildMapHtml(tileRootUri: string, initialOffline: boolean) {
  const safeRoot = JSON.stringify(tileRootUri);
  const startMode = JSON.stringify(initialOffline ? 'offline' : 'topo');
  return `<!DOCTYPE html><html><head>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>${LEAFLET_CSS}
html,body{height:100%;width:100%;margin:0;padding:0;overflow:hidden;background:#dce6ea;}
#map{position:absolute;top:0;left:0;right:0;bottom:0;background:#dce6ea;}
.leaflet-tooltip{font:600 11px sans-serif}
.nn-grid-tile{box-sizing:border-box;border-right:1px solid rgba(15,23,42,0.08);border-bottom:1px solid rgba(15,23,42,0.08);background:#e6eef2;display:flex;align-items:center;justify-content:center;font:600 9px monospace;color:rgba(15,23,42,0.28);}
</style></head><body><div id="map"></div>
<script>${LEAFLET_JS}</script>
<script>
const send = p => { try { window.ReactNativeWebView.postMessage(JSON.stringify(p)); } catch(e){} };
const TILE_ROOT = ${safeRoot};
let mode = ${startMode};
let centered = false;
let missingLocalWarned = false;

window.onerror = function(msg) { send({err: String(msg)}); };

const map = L.map('map', {preferCanvas: true, zoomControl: true, maxZoom: 18, minZoom: 3}).setView([22.5, 78.9], 5);
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution('© Esri / © OpenStreetMap');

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
          wrap.textContent = mode === 'offline' ? 'No cached tile' : '';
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
  const q = L.circleMarker(xy(p), {radius: 7, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false})
    .bindTooltip(el, {permanent, direction: 'top'}).addTo(markers);
  if (click) q.on('click', () => send({tap: {lat: p.lat, lng: p.lng}}));
}

function receive(event) {
  let d;
  try { d = JSON.parse(event.data); } catch(e) { return; }
  if (d.layer && d.layer !== mode) { setLayer(d.layer); }
  if (d.reloadTiles) { setLayer(mode); }
  if (d.focus) { map.setView(xy(d.focus), 15); centered = true; return; }
  if (d.roads) {
    roads.clearLayers();
    L.polyline(d.roads, {weight: 3.5, color: '#0f766e', opacity: 0.85, interactive: false}).addTo(roads);
    return;
  }
  if ('pins' in d || 'me' in d || 'line' in d) {
    markers.clearLayers();
    if (d.me && !centered) { map.setView(xy(d.me), 15); centered = true; }
    (d.blocks || []).forEach(p => L.circle(xy(p), {color: '#c53041', weight: 2, radius: 50, interactive: false}).addTo(markers));
    if ((d.line || []).length) L.polyline(d.line.map(xy), {color: '#0068cc', weight: 6, interactive: false}).addTo(markers);
    if (d.me) {
      if (d.me.acc) L.circle(xy(d.me), {radius: d.me.acc, color: '#246cb5', weight: 1, fillOpacity: 0.08, interactive: false}).addTo(markers);
      dot(d.me, '#1256b5', 'You', false, true);
    }
    (d.assembly || []).forEach(p => dot(p, '#976719', 'Assembly (OSM)', true, false));
    (d.pins || []).forEach(p => dot(p, p.sos ? '#ba1438' : '#008275', (p.sos ? 'SOS · ' : '') + (p.name || p.id).slice(0, 24), true, true));
    if (d.dest) dot(d.dest, '#5c28ac', 'Goal', false, true);
  }
}

document.addEventListener('message', receive);
window.addEventListener('message', receive);
map.on('click', e => send({tap: e.latlng}));
setTimeout(() => { map.invalidateSize(); send({ready: true}); }, 80);
</script></body></html>`;
}

type Fix = Point & {at: number; acc?: number | null};

function Button({title, press, active = false}: {title: string; press: () => void; active?: boolean}) {
  return (
    <Pressable onPress={press} style={[s.btn, active && {backgroundColor: '#0f4c5c'}]}>
      <Text style={{color: active ? '#fff' : '#0f4c5c', fontWeight: '700', fontSize: 12}}>{title}</Text>
    </Pressable>
  );
}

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
  // Only start in Offline mode when truly without internet (BLE_MESH can run alongside Wi-Fi/4G!)
  const initialOfflineRef = useRef(networkMode === 'OFFLINE_QUEUED');
  const [layer, setLayer] = useState<MapLayerMode>(initialOfflineRef.current ? 'offline' : 'topo');
  const [ready, setReady] = useState(false);
  const [watch, setWatch] = useState<Fix | null>(null);
  const [pins, setPins] = useState<SharedPin[]>([]);
  const [net, setNet] = useState<Network | null>(null);
  const [tileMeta, setTileMeta] = useState<OfflineTileMeta | null>(null);
  const [missingOfflineTiles, setMissingOfflineTiles] = useState(false);
  const [webError, setWebError] = useState('');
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
      if (!me) Alert.alert('GPS Needed', 'Wait for a live GPS fix before saving your offline map.');
      return;
    }
    Alert.alert(
      'Save offline map here?',
      'Downloads real terrain tiles (~1–1.5 MB, z12–z15) plus walking streets (~1.4 km) around your current GPS for offline use.',
      [
        {text: 'Cancel'},
        {
          text: 'Save Map',
          onPress: async () => {
            setBusyLabel('Saving tiles...');
            try {
              const tileRes = await saveOfflineTiles(me, (d, t) => setBusyLabel(`Tiles ${d}/${t}`));
              if (tileRes.meta) setTileMeta(tileRes.meta);
              setBusyLabel('Saving streets...');
              let streetMsg = '';
              try {
                const n = await saveNetwork(me);
                setNet(n);
                streetMsg = ` + ${n.edges.length} walking links`;
              } catch {
                streetMsg = ' (streets unavailable — Overpass busy)';
              }
              setMissingOfflineTiles(false);
              if (ready) post({reloadTiles: true});
              Alert.alert(
                'Offline Map Saved',
                `Saved ${tileRes.saved} terrain tiles${streetMsg}. Ready for Airplane Mode.`
              );
            } catch (e) {
              Alert.alert('Download Failed', String(e) + '. Check internet and retry.');
            } finally {
              setBusyLabel('');
            }
          },
        },
      ]
    );
  };

  const share = () => {
    if (!me || !precise) return Alert.alert('Wait for GPS accuracy of 50 m or better');
    Alert.alert(
      'Share this position once?',
      'Nearby phones and relays can read your coordinates and ID. Pins expire on this map after five minutes.',
      [
        {text: 'Cancel'},
        {
          text: 'Share',
          onPress: async () => {
            if (Date.now() - me.at > 90000) return Alert.alert('Fix expired');
            try {
              const n = await shareMapPin(me.lat, me.lng);
              Alert.alert(n ? 'Pin submitted · delivery unconfirmed' : 'No BLE links available');
            } catch {
              Alert.alert('Mesh unavailable');
            }
          },
        },
      ]
    );
  };

  const others = peers.filter((p) => !pins.some((q) => q.id === (p.nodeId || p.id)));

  return (
    <View style={s.root}>
      <View style={s.row}>
        {onBack && <Button title="Back" press={onBack} />}
        <View style={{flex: 1}}>
          <Text style={s.title}>Terrain & Offline Map</Text>
          <Text style={s.note}>
            {me
              ? `GPS ±${me.acc ? Math.round(me.acc) : '?'} m · ${Math.max(0, Math.round((now - me.at) / 1000))}s ago`
              : 'Waiting for GPS fix'}
          </Text>
        </View>
        <Button title="Share pin" press={share} />
      </View>

      {/* Layer Switcher Bar */}
      <View style={s.layerBar}>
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
        <View style={s.warnBar}>
          <Text style={s.warnText}>
            No offline tiles cached for this spot yet. Go online briefly and tap "Save Map".
          </Text>
        </View>
      )}
      {Boolean(webError) && (
        <View style={s.warnBar}>
          <Text style={s.warnText}>Map error: {webError}</Text>
        </View>
      )}

      <View style={{flex: 1, minHeight: 280}}>
        <MapView
          ref={web}
          style={{flex: 1}}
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
          onError={(e: any) => setWebError(String(e?.nativeEvent?.description || 'WebView load failed'))}
          onLoadStart={() => setReady(false)}
          onMessage={(ev: {nativeEvent: {data: string}}) => {
            try {
              const p = JSON.parse(ev.nativeEvent.data);
              if (p.ready) setReady(true);
              if (p.missingOffline) setMissingOfflineTiles(true);
              if (p.err) setWebError(String(p.err));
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
      </View>

      <View
        style={{
          padding: 12,
          paddingBottom: Math.max(insets.bottom, 16) + 8,
          gap: 6,
          backgroundColor: '#fff',
          borderTopWidth: 1,
          borderColor: '#e2e8f0',
        }}
      >
        <Text style={s.title}>
          {block
            ? 'Tap centre of blocked area'
            : route?.message ||
              (net
                ? 'Tap a street or pin for a walking route'
                : tileMeta
                ? 'Terrain cached offline — tap Update Map for streets'
                : 'Tap "Save Map" online once to cache terrain + streets')}
        </Text>
        {isRedZone && (
          <Text style={[s.note, {color: '#b91c1c', fontWeight: '700'}]}>
            Hazard zone active — verify official instructions.
          </Text>
        )}
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {me && <Button title="Locate" press={() => post({focus: me})} />}
          <Button active title={busyLabel || (tileMeta ? 'Update Map' : 'Save Map')} press={downloadPack} />
          <Button active={block} title={block ? 'Cancel block' : 'Block 50 m'} press={() => setBlock(!block)} />
          {blocks.length > 0 && <Button title="Undo block" press={() => setBlocks((old) => old.slice(0, -1))} />}
          {dest && <Button title="Clear goal" press={() => setDest(null)} />}
        </ScrollView>
        <Text style={s.note}>
          {tileMeta ? `${tileMeta.count} offline tiles cached` : 'No downloaded tiles yet'} ·{' '}
          {net ? `${net.edges.length} walking links` : 'No streets cached'} · {pins.length} pins ·{' '}
          {others.length} peers
        </Text>
      </View>
    </View>
  );
};

export default MapScreen;

const s = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#fff'},
  row: {flexDirection: 'row', alignItems: 'center', padding: 10, gap: 8},
  title: {color: '#0d3148', fontWeight: '800', fontSize: 14},
  note: {color: '#41576b', lineHeight: 16, fontSize: 11.5},
  btn: {
    paddingVertical: 8,
    paddingHorizontal: 11,
    borderRadius: 9,
    marginRight: 6,
    backgroundColor: '#e7f2f5',
  },
  layerBar: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 10,
    paddingBottom: 8,
    backgroundColor: '#fff',
  },
  layerPill: {
    paddingVertical: 5,
    paddingHorizontal: 11,
    borderRadius: 999,
    backgroundColor: '#f1f5f9',
  },
  layerPillActive: {backgroundColor: '#0f4c5c'},
  layerText: {fontSize: 11.5, fontWeight: '700', color: '#475569'},
  layerTextActive: {color: '#fff'},
  warnBar: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: '#fef3c7',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#fcd34d',
  },
  warnText: {fontSize: 11.5, fontWeight: '600', color: '#92400e'},
});
