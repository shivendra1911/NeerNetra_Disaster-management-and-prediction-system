import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Alert, Modal, Pressable, Share as RNShare, StyleSheet, Text, TouchableWithoutFeedback, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {WebView} from 'react-native-webview';
import * as Location from 'expo-location';
import {Crosshair, ShieldAlert} from 'lucide-react-native';
import {LocationSyncPayload, MeshPeer} from '../types';
import {
  currentHazards,
  currentMapPins,
  reportHazardPin,
  SharedHazardZone,
  SharedPin,
  shareMapPin,
  subscribeToHazardsUpdated,
} from '../services/gattServerBridge';
import {LEAFLET_CSS, LEAFLET_JS} from '../services/leafletBundle';
import {
  cachedDem,
  cachedNetwork,
  cachedTileMeta,
  OFFLINE_TILE_ROOT_URI,
  OfflineTileMeta,
  saveDemGrid,
  saveNetwork,
  saveOfflineTiles,
} from '../services/offlineMapManager';
import {
  DemGrid,
  EDGE_UNDERPASS,
  findHighGround,
  FloodScenario,
  HazardBlock,
  HighGroundMode,
  Network,
  Point,
  sampleElevation,
  valid,
  walk,
} from '../services/walkingGraph';
import {formatRelativeTime, friendlyName} from '../services/friendlyName';

interface MapScreenProps {
  lastLocation: LocationSyncPayload | null;
  peers: MeshPeer[];
  isRedZone: boolean;
  networkMode: string;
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
.leaflet-tooltip{font:700 12px -apple-system,sans-serif;border:none;border-radius:10px;box-shadow:0 2px 10px rgba(15,23,42,.18);padding:4px 9px;color:#0f172a;max-width:210px;white-space:normal;}
.leaflet-control-zoom{border:none!important;box-shadow:0 4px 16px rgba(15,23,42,.18)!important;border-radius:14px!important;overflow:hidden;margin:68px 12px 0 0!important;}
.leaflet-control-zoom a{width:40px!important;height:40px!important;line-height:40px!important;font-size:20px!important;color:#0f172a!important;font-weight:700!important;}
.leaflet-control-attribution{font-size:9px!important;background:rgba(255,255,255,.78)!important;border-radius:6px!important;padding:2px 6px!important;margin:68px 0 0 12px!important;box-shadow:0 1px 4px rgba(15,23,42,.1)!important;}
.nn-grid-tile{box-sizing:border-box;border-right:1px solid rgba(15,23,42,0.06);border-bottom:1px solid rgba(15,23,42,0.06);background:#edf2f7;}
@keyframes nnPulse{0%{transform:scale(0.8);opacity:.65}70%{transform:scale(2.1);opacity:0}100%{opacity:0}}
.nn-me-wrap{position:relative;width:20px;height:20px;}
.nn-me-pulse{position:absolute;inset:0;border-radius:999px;background:#2563eb;animation:nnPulse 2.2s infinite ease-out;}
.nn-me-dot{position:absolute;inset:3px;border-radius:999px;background:#2563eb;border:2.5px solid #fff;box-shadow:0 2px 8px rgba(37,99,235,.5);}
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

const waterLayer = L.layerGroup().addTo(map);
const roads = L.layerGroup().addTo(map);
const markers = L.layerGroup().addTo(map);
const xy = p => [p.lat, p.lng];

function dot(p, color, label, click, permanent=false, radius=8, dir='auto') {
  const el = document.createElement('span');
  el.textContent = label;
  const q = L.circleMarker(xy(p), {radius, color: '#fff', weight: 2.5, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false})
    .bindTooltip(el, {permanent, direction: dir, offset: [0, -7]}).addTo(markers);
  if (click) q.on('click', () => send({tap: {lat: p.lat, lng: p.lng}}));
}

function receive(event) {
  let d;
  try { d = JSON.parse(event.data); } catch(e) { return; }
  if (d.layer && d.layer !== mode) setLayer(d.layer);
  if (d.reloadTiles) setLayer(mode);
  if (d.focus) { map.setView(xy(d.focus), 15); centered = true; return; }
  if (d.fit && d.fit.length >= 2) {
    try { map.fitBounds(d.fit.map(xy), {paddingTopLeft: [84, 130], paddingBottomRight: [84, 265], maxZoom: 16}); } catch(e) {}
    return;
  }
  if ('water' in d) {
    waterLayer.clearLayers();
    if ((d.water || []).length) {
      L.polyline(d.water, {weight: 3, color: '#0ea5e9', opacity: 0.58, interactive: false}).addTo(waterLayer);
    }
  }
  if ('roads' in d) {
    roads.clearLayers();
    if ((d.roads || []).length) {
      L.polyline(d.roads, {weight: 2, color: '#0f766e', opacity: 0.25, interactive: false}).addTo(roads);
    }
    if ((d.underpasses || []).length && d.avoidFlood) {
      d.underpasses.forEach(u => {
        L.circle(xy(u), {radius: 26, color: '#d97706', fillColor: '#f59e0b', fillOpacity: 0.36, weight: 2, interactive: false}).addTo(roads);
      });
    }
    return;
  }
  if ('pins' in d || 'me' in d || 'line' in d || 'hazards' in d) {
    markers.clearLayers();
    if (d.me && !centered) { map.setView(xy(d.me), 15); centered = true; }
    (d.hazards || []).forEach(hz => {
      const col = hz.confirmed ? '#dc2626' : '#d97706';
      const c = L.circle(xy(hz), {
        color: col,
        fillColor: col,
        fillOpacity: hz.confirmed ? 0.22 : 0.14,
        weight: hz.confirmed ? 2.5 : 2,
        dashArray: hz.confirmed ? null : '6,5',
        radius: hz.radiusM || 50,
        bubblingMouseEvents: false
      }).addTo(markers);
      const lbl = hz.confirmed ? ('Flooded · ' + hz.confirmCount + (hz.confirmCount === 1 ? ' (you)' : ' phones')) : '1 report · tap to confirm';
      c.bindTooltip(lbl, {permanent: false, direction: 'top'});
      c.on('click', () => send({hazardTap: hz.id}));
    });
    if ((d.fastestLine || []).length) {
      L.polyline(d.fastestLine.map(xy), {color: '#64748b', weight: 3.5, opacity: 0.65, dashArray: '7,7', interactive: false}).addTo(markers);
    }
    if ((d.line || []).length) {
      L.polyline(d.line.map(xy), {color: '#fff', weight: 9, opacity: 0.92, interactive: false}).addTo(markers);
      L.polyline(d.line.map(xy), {color: '#0284c7', weight: 5, interactive: false}).addTo(markers);
    }
    if (d.me) {
      if (d.me.acc && d.me.acc < 300) L.circle(xy(d.me), {radius: d.me.acc, color: '#2563eb', weight: 1, fillOpacity: 0.08, interactive: false}).addTo(markers);
      const icon = L.divIcon({className: '', html: '<div class="nn-me-wrap"><div class="nn-me-pulse"></div><div class="nn-me-dot"></div></div>', iconSize: [20, 20], iconAnchor: [10, 10]});
      L.marker(xy(d.me), {icon, interactive: false}).addTo(markers);
    }
    (d.havens || []).slice(0, 14).forEach(h => dot(h, '#059669', h.name || 'Safe spot', true, false, 6.5, 'auto'));
    (d.pins || []).forEach(p => dot(p, p.sos ? '#dc2626' : '#0f766e', (p.sos ? 'SOS · ' : '') + (p.label || 'Nearby'), true, true, 8, 'auto'));
    if (d.dest) {
      // Choose left/right tooltip direction automatically so labels never clip off the screen edges
      const ptPx = map.latLngToContainerPoint(xy(d.dest));
      const sz = map.getSize();
      const dir = ptPx.x < sz.x * 0.4 ? 'right' : ptPx.x > sz.x * 0.6 ? 'left' : 'top';
      dot(d.dest, '#7c3aed', d.destLabel || 'Destination', false, true, 9, dir);
    }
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
  targetHavenCoords,
}) => {
  const insets = useSafeAreaInsets();
  const web = useRef<WebView>(null);
  const initialOfflineRef = useRef(networkMode === 'OFFLINE_QUEUED');
  const [layer, setLayer] = useState<MapLayerMode>(initialOfflineRef.current ? 'offline' : 'topo');
  const [ready, setReady] = useState(false);
  const [watch, setWatch] = useState<Fix | null>(null);
  const [pins, setPins] = useState<SharedPin[]>([]);
  const [hazards, setHazards] = useState<SharedHazardZone[]>([]);
  const [selectedHazard, setSelectedHazard] = useState<SharedHazardZone | null>(null);
  const [net, setNet] = useState<Network | null>(null);
  const [dem, setDem] = useState<DemGrid | null>(null);
  const [tileMeta, setTileMeta] = useState<OfflineTileMeta | null>(null);
  const [missingOfflineTiles, setMissingOfflineTiles] = useState(false);
  const [dest, setDest] = useState<Point | null>(targetHavenCoords || null);
  const [destLabel, setDestLabel] = useState<string>(targetHavenCoords ? 'Last seen' : 'Destination');
  const [hgMode, setHgMode] = useState<HighGroundMode | null>(null);
  const [blockMode, setBlockMode] = useState(false);
  const [avoidFlood, setAvoidFlood] = useState<boolean>(true);
  const [now, tick] = useState(Date.now);
  const [busyLabel, setBusyLabel] = useState('');

  useEffect(() => {
    if (targetHavenCoords && valid(targetHavenCoords)) {
      setDest(targetHavenCoords);
      setDestLabel('Last seen');
      setHgMode(null);
    }
  }, [targetHavenCoords?.lat, targetHavenCoords?.lng]);

  useEffect(() => {
    if (isRedZone) setAvoidFlood(true);
  }, [isRedZone]);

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
      currentHazards()
        .then((list) => {
          if (active) setHazards(list);
        })
        .catch(() => {});
    };
    refresh();
    const unsubHz = subscribeToHazardsUpdated((list) => {
      if (active) setHazards(list);
    });
    const timer = setInterval(refresh, 5000);
    cachedNetwork().then((n) => {
      if (active && n) setNet((old) => old || n);
    });
    cachedDem().then((d) => {
      if (active && d) setDem((old) => old || d);
    });
    cachedTileMeta().then((m) => {
      if (active && m) setTileMeta(m);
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
      unsubHz();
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

  const me = valid(fix) && now - fix.at < 120000 && now - fix.at >= -10000 ? fix : null;
  const usableGps = !!me && (me.acc == null || me.acc <= 250);
  const myElev = me ? sampleElevation(dem, me) : null;
  const scenario: FloodScenario = avoidFlood ? 'flood' : 'dry';

  const blocks = useMemo<HazardBlock[]>(
    () => hazards.map((h) => ({lat: h.lat, lng: h.lng, radiusM: h.radiusM || 50, confirmed: h.confirmed})),
    [hazards]
  );

  const route = useMemo(
    () => (me && usableGps && net && dest ? walk(net, me, dest, blocks, {dem, scenario}) : null),
    [me, usableGps, net, dest, blocks, dem, scenario]
  );

  const hgShelter = useMemo(
    () => (me && usableGps && net && hgMode !== null ? findHighGround(net, me, blocks, dem, scenario, 'shelter') : null),
    [me, usableGps, net, blocks, dem, scenario, hgMode]
  );
  const hgPeak = useMemo(
    () => (me && usableGps && net && hgMode !== null ? findHighGround(net, me, blocks, dem, scenario, 'peak') : null),
    [me, usableGps, net, blocks, dem, scenario, hgMode]
  );

  const underpassPts = useMemo(() => {
    if (!net) return [];
    const seen = new Set<number>();
    const out: Point[] = [];
    for (const [u, v, , flags = 0] of net.edges) {
      if ((flags & EDGE_UNDERPASS) !== 0) {
        if (!seen.has(u) && net.nodes[u]) {
          seen.add(u);
          out.push(net.nodes[u]);
        }
        if (!seen.has(v) && net.nodes[v]) {
          seen.add(v);
          out.push(net.nodes[v]);
        }
      }
    }
    return out;
  }, [net]);

  const displayPins = useMemo(
    () =>
      pins.map((p) => ({
        lat: p.lat,
        lng: p.lng,
        sos: p.sos,
        label: friendlyName(p.name, 'Nearby person'),
      })),
    [pins]
  );

  const post = (data: object) => web.current?.postMessage(JSON.stringify(data));

  useEffect(() => {
    if (ready) {
      setMissingOfflineTiles(false);
      post({layer});
    }
  }, [ready, layer]);

  useEffect(() => {
    if (!ready || !net) return;
    post({
      water: (net.waterways || []).map(([a, b]) => [
        [a.lat, a.lng],
        [b.lat, b.lng],
      ]),
      roads: net.edges.map(([u, v]) => [net.nodes[u], net.nodes[v]].map((p) => [p.lat, p.lng])),
      underpasses: underpassPts,
      avoidFlood,
    });
  }, [ready, net, underpassPts, avoidFlood]);

  useEffect(() => {
    if (!ready) return;
    post({
      me,
      pins: displayPins,
      dest,
      destLabel,
      hazards,
      havens: net?.havens || [],
      line: route?.line || [],
      fastestLine: route?.fastestLine || [],
    });
  }, [ready, me, displayPins, dest, destLabel, hazards, net, route]);

  const applyHighGround = (mode: HighGroundMode) => {
    if (!me || !usableGps) {
      return Alert.alert('Waiting for GPS', 'Move near a window or outdoors so your location loads.');
    }
    if (!net) {
      return Alert.alert('Save map first', 'Tap Save Map while online to download roads, buildings, and heights.');
    }
    const found = findHighGround(net, me, blocks, dem, scenario, mode);
    if (!found) {
      return Alert.alert('No spot found', 'Save the map online to load nearby schools, shelters, and elevation.');
    }
    setHgMode(mode);
    setDest(found.target);
    setDestLabel(found.gainM != null && found.gainM > 0 ? `${found.label} (+${Math.round(found.gainM)} m)` : found.label);
    if (ready) post({fit: [me, found.target]});
  };

  const downloadPack = () => {
    if (!me || busyLabel) {
      if (!me) Alert.alert('Waiting for GPS', 'Please wait until your location appears on the map.');
      return;
    }
    setBusyLabel('Saving…');
    (async () => {
      try {
        const tileRes = await saveOfflineTiles(me, (d, t) => setBusyLabel(`${d}/${t}`));
        if (tileRes.meta) setTileMeta(tileRes.meta);
        setBusyLabel('Roads…');
        let gotRoads = false;
        let gotDem = false;
        try {
          const n = await saveNetwork(me);
          setNet(n);
          gotRoads = true;
        } catch {}
        setBusyLabel('Heights…');
        try {
          const d = await saveDemGrid(me);
          if (d) {
            setDem(d);
            gotDem = true;
          }
        } catch {}
        setMissingOfflineTiles(false);
        if (ready) post({reloadTiles: true});
        const extras = [gotRoads ? 'roads & safe buildings' : null, gotDem ? 'elevation data' : null].filter(Boolean);
        Alert.alert(
          'Map saved offline',
          extras.length
            ? `Saved ${tileRes.saved} map tiles plus ${extras.join(' and ')}.`
            : `Saved ${tileRes.saved} map tiles. Try again online for roads and elevation.`
        );
      } catch {
        Alert.alert('Could not save map', 'Check your internet connection and try again.');
      } finally {
        setBusyLabel('');
      }
    })();
  };

  const markFloodedAt = async (pt: Point) => {
    try {
      const sent = await reportHazardPin(pt.lat, pt.lng, '', 'FLOOD');
      const list = await currentHazards();
      setHazards(list);
      Alert.alert(
        'Flooded spot marked',
        sent > 0
          ? `Shared with ${sent} nearby ${sent === 1 ? 'connection' : 'connections'}. Your route now avoids it.`
          : 'Saved on your phone and queued to share with the next nearby phone.'
      );
    } catch {
      Alert.alert('Could not save', 'Try again in a moment.');
    }
  };

  const voteOnHazard = async (hz: SharedHazardZone, vote: 'FLOOD' | 'CLEAR') => {
    setSelectedHazard(null);
    try {
      await reportHazardPin(hz.lat, hz.lng, hz.id, vote);
      const list = await currentHazards();
      setHazards(list);
      Alert.alert(
        vote === 'FLOOD' ? 'Confirmed flooded' : 'Clear vote sent',
        vote === 'FLOOD'
          ? 'Shared with nearby phones so everyone routes around it.'
          : 'Nearby phones will lift this warning once confirmed clear.'
      );
    } catch {
      Alert.alert('Could not update');
    }
  };

  const shareLocation = async () => {
    if (!me) return Alert.alert('Waiting for GPS', 'Try again once your location loads.');
    try {
      const n = await shareMapPin(me.lat, me.lng);
      if (n > 0) Alert.alert('Shared nearby', `Sent your location to ${n} nearby ${n === 1 ? 'phone' : 'phones'}.`);
      else await RNShare.share({message: `My location: https://maps.google.com/?q=${me.lat.toFixed(5)},${me.lng.toFixed(5)}`});
    } catch {
      Alert.alert('Could not share');
    }
  };

  // Clear human status line
  let titleText = 'Tap map to pick a destination';
  let subText = '';
  let titleColor = '#0f172a';
  if (blockMode) {
    titleText = 'Tap the flooded street on the map';
    subText = 'Shared offline with nearby phones automatically';
    titleColor = '#b91c1c';
  } else if (dest) {
    if (!me) {
      titleText = 'Waiting for your GPS location…';
      subText = 'Move slightly outdoors or near a window';
    } else if (!usableGps) {
      titleText = 'Location signal too weak';
      subText = 'Waiting for a clearer fix';
    } else if (!net) {
      titleText = 'Tap Save Map for flood routing';
      subText = 'Downloads local roads, safe buildings & heights';
      titleColor = '#92400e';
    } else if (route?.line?.length) {
      titleText = route.message;
      const parts: string[] = [];
      if (avoidFlood && route.fastestLine && route.fastestDistanceM) {
        parts.push(`Detours around hazard (short path ${Math.round(route.fastestDistanceM)} m)`);
      } else if (myElev != null) {
        parts.push(`Here ${Math.round(myElev)} m`);
      }
      if (hazards.length > 0) parts.push(`${hazards.length} flooded ${hazards.length === 1 ? 'spot' : 'spots'}`);
      if (!dem) parts.push('Save Map for heights');
      subText = parts.join(' · ') || (avoidFlood ? 'Flood avoidance on' : 'Shortest dry path');
      titleColor = '#0369a1';
    } else if (route?.message) {
      titleText = route.message;
      subText = 'Try High Ground or tap a warning to mark clear';
      titleColor = '#b91c1c';
    }
  } else {
    const parts: string[] = [];
    if (dem && myElev != null) parts.push(`${Math.round(myElev)} m high`);
    if (hazards.length > 0) parts.push(`${hazards.length} flooded`);
    else if (tileMeta) parts.push('Offline ready');
    if (peers.length > 0) parts.push(`${peers.length} nearby`);
    titleText = parts.length ? parts.join(' · ') : 'Tap map for a safe route';
    subText = dem
      ? avoidFlood
        ? 'Avoids flooded reports, underpasses & low dips'
        : 'Shortest path · tap Avoid Flood to protect route'
      : 'Save Map online for offline terrain & flood routing';
  }

  return (
    <View style={s.root}>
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
            if (p.hazardTap) {
              const found = hazards.find((h) => h.id === p.hazardTap);
              if (found) setSelectedHazard(found);
              return;
            }
            if (valid(p.tap)) {
              if (blockMode) {
                setBlockMode(false);
                void markFloodedAt(p.tap);
              } else {
                setHgMode(null);
                setDest(p.tap);
                setDestLabel('Destination');
              }
            }
          } catch {}
        }}
      />

      {/* Top Floating Layer Bar */}
      <View style={s.topFloat}>
        <View style={s.layerPillRow}>
          {(['topo', 'street', 'sat', 'offline'] as MapLayerMode[]).map((m) => (
            <Pressable key={m} onPress={() => setLayer(m)} style={[s.layerPill, layer === m && s.layerPillActive]}>
              <Text style={[s.layerText, layer === m && s.layerTextActive]}>
                {m === 'topo' ? 'Terrain' : m === 'street' ? 'Street' : m === 'sat' ? 'Satellite' : 'Offline'}
              </Text>
            </Pressable>
          ))}
        </View>
        {layer === 'offline' && missingOfflineTiles && (
          <View style={s.warnChip}>
            <Text style={s.warnText}>Not saved here yet — tap Save Map</Text>
          </View>
        )}
        {isRedZone && (
          <View style={[s.warnChip, {backgroundColor: '#fef2f2', borderColor: '#fca5a5'}]}>
            <Text style={[s.warnText, {color: '#b91c1c'}]}>Active flood risk</Text>
          </View>
        )}
      </View>

      {/* Compact Floating Crosshair Locate Button right beneath Zoom */}
      <Pressable
        onPress={() => me && post({focus: me})}
        style={s.locateFab}
        accessibilityLabel="Center on my location"
      >
        <Crosshair size={20} color="#0f172a" />
      </Pressable>

      {/* Clean Bottom Action Card */}
      <View style={[s.bottomCard, {marginBottom: Math.max(insets.bottom, 12)}]}>
        <View style={s.headerRow}>
          <View style={{flex: 1}}>
            <Text style={[s.statusTitle, {color: titleColor}]} numberOfLines={2}>
              {titleText}
            </Text>
            {!!subText && (
              <Text style={s.statusSub} numberOfLines={2}>
                {subText}
              </Text>
            )}
          </View>
          <Pressable
            onPress={() => setAvoidFlood((v) => !v)}
            style={[s.avoidPill, avoidFlood && s.avoidPillOn]}
            accessibilityLabel="Toggle flood avoidance"
          >
            <Text style={[s.avoidText, avoidFlood && {color: '#fff'}]} numberOfLines={1}>
              {avoidFlood ? 'Flood ON' : 'Shortest'}
            </Text>
          </Pressable>
        </View>

        {/* Smart High Ground choice strip when High Ground is active */}
        {hgMode !== null && (hgShelter || hgPeak) && (
          <View style={s.hgRow}>
            {hgShelter && (
              <Pressable
                onPress={() => applyHighGround('shelter')}
                style={[s.hgPill, hgMode === 'shelter' && s.hgPillActive]}
              >
                <Text style={[s.hgTitle, hgMode === 'shelter' && {color: '#fff'}]} numberOfLines={1}>
                  Safe Building
                </Text>
                <Text style={[s.hgSub, hgMode === 'shelter' && {color: '#d1fae5'}]} numberOfLines={1}>
                  {hgShelter.gainM != null && hgShelter.gainM > 0 ? `+${Math.round(hgShelter.gainM)} m · ` : ''}
                  {hgShelter.distanceM} m
                </Text>
              </Pressable>
            )}
            {hgPeak && (
              <Pressable
                onPress={() => applyHighGround('peak')}
                style={[s.hgPill, hgMode === 'peak' && s.hgPillActive]}
              >
                <Text style={[s.hgTitle, hgMode === 'peak' && {color: '#fff'}]} numberOfLines={1}>
                  Highest Ground
                </Text>
                <Text style={[s.hgSub, hgMode === 'peak' && {color: '#d1fae5'}]} numberOfLines={1}>
                  {hgPeak.gainM != null && hgPeak.gainM > 0 ? `+${Math.round(hgPeak.gainM)} m · ` : ''}
                  {hgPeak.distanceM} m
                </Text>
              </Pressable>
            )}
          </View>
        )}

        {/* Only 3 Big Single-Line Buttons (zero truncation on 360dp+ screens) */}
        <View style={s.btnRow}>
          <Pressable
            onPress={() => applyHighGround(hgMode === 'peak' ? 'peak' : 'shelter')}
            style={[s.actionBtn, s.primaryBtn, {flex: 1.3}]}
          >
            <Text style={s.primaryText} numberOfLines={1}>High Ground</Text>
          </Pressable>
          <Pressable
            onPress={() => setBlockMode(!blockMode)}
            style={[s.actionBtn, {flex: 0.95}, blockMode ? s.dangerBtn : s.warnBtn]}
          >
            <Text style={[s.primaryText, !blockMode && {color: '#991b1b'}]} numberOfLines={1}>
              {blockMode ? 'Cancel' : 'Flooded'}
            </Text>
          </Pressable>
          <Pressable onPress={downloadPack} style={[s.actionBtn, s.darkBtn, {flex: 0.95}]}>
            <Text style={s.primaryText} numberOfLines={1}>
              {busyLabel || (tileMeta && dem ? 'Update' : 'Save Map')}
            </Text>
          </Pressable>
        </View>

        <View style={s.subRow}>
          <Pressable onPress={shareLocation} hitSlop={8}>
            <Text style={s.subLink}>Share location</Text>
          </Pressable>
          {dest && (
            <Pressable
              onPress={() => {
                setDest(null);
                setHgMode(null);
              }}
              hitSlop={8}
            >
              <Text style={s.subLink}>Clear route</Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* Crowd Confirmation Sheet when tapping a Flood Hazard Circle */}
      <Modal visible={Boolean(selectedHazard)} transparent animationType="fade" onRequestClose={() => setSelectedHazard(null)}>
        <TouchableWithoutFeedback onPress={() => setSelectedHazard(null)}>
          <View style={s.modalBackdrop}>
            <TouchableWithoutFeedback>
              <View style={s.modalCard}>
                {selectedHazard && (
                  <>
                    <View style={s.modalHead}>
                      <ShieldAlert size={24} color={selectedHazard.confirmed ? '#dc2626' : '#d97706'} />
                      <View style={{flex: 1}}>
                        <Text style={s.modalTitle}>
                          {selectedHazard.confirmed ? 'Confirmed Flooded Road' : 'Reported Flooded Road'}
                        </Text>
                        <Text style={s.modalSub}>
                          {selectedHazard.confirmCount} {selectedHazard.confirmCount === 1 ? 'report' : 'reports'} ·{' '}
                          {formatRelativeTime(selectedHazard.updatedAt)}
                        </Text>
                      </View>
                    </View>
                    <View style={{gap: 10}}>
                      <Pressable style={[s.modalBtn, {backgroundColor: '#dc2626'}]} onPress={() => voteOnHazard(selectedHazard, 'FLOOD')}>
                        <Text style={s.modalBtnText}>Still Flooded — Confirm</Text>
                      </Pressable>
                      <Pressable style={[s.modalBtn, {backgroundColor: '#059669'}]} onPress={() => voteOnHazard(selectedHazard, 'CLEAR')}>
                        <Text style={s.modalBtnText}>Road Clear Now</Text>
                      </Pressable>
                      <Pressable style={[s.modalBtn, {backgroundColor: '#f1f5f9'}]} onPress={() => setSelectedHazard(null)}>
                        <Text style={[s.modalBtnText, {color: '#0f172a'}]}>Close</Text>
                      </Pressable>
                    </View>
                  </>
                )}
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>
    </View>
  );
};

export default MapScreen;

const s = StyleSheet.create({
  root: {flex: 1, backgroundColor: '#e2e8f0'},
  topFloat: {position: 'absolute', top: 10, left: 10, right: 10, alignItems: 'center', gap: 6},
  layerPillRow: {
    flexDirection: 'row',
    backgroundColor: 'rgba(255,255,255,0.96)',
    padding: 4,
    borderRadius: 999,
    gap: 2,
    shadowColor: '#0f172a',
    shadowOpacity: 0.14,
    shadowRadius: 10,
    shadowOffset: {width: 0, height: 3},
    elevation: 4,
  },
  layerPill: {paddingVertical: 8, paddingHorizontal: 14, borderRadius: 999},
  layerPillActive: {backgroundColor: '#0f172a'},
  layerText: {fontSize: 13, fontWeight: '700', color: '#475569'},
  layerTextActive: {color: '#fff'},
  warnChip: {
    backgroundColor: '#fef3c7',
    borderWidth: 1,
    borderColor: '#fcd34d',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
  },
  warnText: {fontSize: 12, fontWeight: '700', color: '#92400e'},
  locateFab: {
    position: 'absolute',
    right: 12,
    top: 158,
    width: 40,
    height: 40,
    borderRadius: 14,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#0f172a',
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: {width: 0, height: 3},
    elevation: 5,
  },
  bottomCard: {
    position: 'absolute',
    left: 10,
    right: 10,
    bottom: 0,
    backgroundColor: 'rgba(255,255,255,0.98)',
    borderRadius: 22,
    padding: 14,
    gap: 10,
    shadowColor: '#0f172a',
    shadowOpacity: 0.16,
    shadowRadius: 14,
    shadowOffset: {width: 0, height: 4},
    elevation: 6,
  },
  headerRow: {flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10},
  statusTitle: {fontSize: 15, fontWeight: '800', color: '#0f172a', lineHeight: 20},
  statusSub: {fontSize: 12.5, fontWeight: '500', color: '#475569', marginTop: 2, lineHeight: 17},
  avoidPill: {
    backgroundColor: '#f1f5f9',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    minHeight: 36,
    justifyContent: 'center',
  },
  avoidPillOn: {backgroundColor: '#0284c7'},
  avoidText: {fontSize: 12.5, fontWeight: '800', color: '#334155'},
  hgRow: {flexDirection: 'row', gap: 8},
  hgPill: {
    flex: 1,
    backgroundColor: '#f0fdf4',
    borderWidth: 1,
    borderColor: '#bbf7d0',
    borderRadius: 12,
    paddingVertical: 8,
    paddingHorizontal: 10,
    alignItems: 'center',
  },
  hgPillActive: {backgroundColor: '#059669', borderColor: '#059669'},
  hgTitle: {fontSize: 13, fontWeight: '800', color: '#065f46'},
  hgSub: {fontSize: 12, fontWeight: '600', color: '#047857', marginTop: 1},
  btnRow: {flexDirection: 'row', gap: 8},
  actionBtn: {
    flex: 1,
    minHeight: 48,
    paddingHorizontal: 6,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {backgroundColor: '#059669'},
  warnBtn: {backgroundColor: '#fee2e2', borderWidth: 1, borderColor: '#fca5a5'},
  darkBtn: {backgroundColor: '#0f172a'},
  dangerBtn: {backgroundColor: '#dc2626'},
  primaryText: {fontSize: 13, fontWeight: '800', color: '#fff'},
  subRow: {flexDirection: 'row', gap: 20, paddingHorizontal: 2, paddingTop: 1},
  subLink: {fontSize: 13, fontWeight: '700', color: '#0f766e'},
  modalBackdrop: {flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', justifyContent: 'flex-end', padding: 16},
  modalCard: {backgroundColor: '#fff', borderRadius: 24, padding: 20, gap: 16},
  modalHead: {flexDirection: 'row', alignItems: 'center', gap: 12},
  modalTitle: {fontSize: 17, fontWeight: '800', color: '#0f172a'},
  modalSub: {fontSize: 13.5, color: '#64748b', marginTop: 2},
  modalBtn: {minHeight: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center'},
  modalBtnText: {fontSize: 15, fontWeight: '800', color: '#fff'},
});
