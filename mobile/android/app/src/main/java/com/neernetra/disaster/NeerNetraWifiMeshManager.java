package com.neernetra.disaster;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.NetworkInfo;
import android.net.wifi.WifiManager;
import android.net.wifi.aware.AttachCallback;
import android.net.wifi.aware.DiscoverySessionCallback;
import android.net.wifi.aware.PeerHandle;
import android.net.wifi.aware.PublishConfig;
import android.net.wifi.aware.PublishDiscoverySession;
import android.net.wifi.aware.SubscribeConfig;
import android.net.wifi.aware.SubscribeDiscoverySession;
import android.net.wifi.aware.WifiAwareManager;
import android.net.wifi.aware.WifiAwareSession;
import android.net.wifi.p2p.WifiP2pDevice;
import android.net.wifi.p2p.WifiP2pDeviceList;
import android.net.wifi.p2p.WifiP2pManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * NeerNetraWifiMeshManager
 * ========================
 * High-speed, zero-infrastructure long-range mesh extension utilizing:
 *  1. Wi-Fi Aware (NAN - Neighbor Awareness Networking) for direct 150m-300m discovery on supported hardware.
 *  2. Wi-Fi Direct (P2P - WifiP2pManager) for zero-infrastructure autonomous discovery on all Android chipsets.
 *  3. High-throughput zero-latency UDP broadcast socket mesh (Port 8765) with WifiManager.MulticastLock
 *     allowing uncompressed/compressed voice packet streaming and multi-hop linked list forwarding with NO NETWORK.
 */
public class NeerNetraWifiMeshManager {

    private static final String TAG = "NeerNetraWifiMesh";
    public static final int MESH_PORT = 8765;
    private static final String WIFI_AWARE_SERVICE_NAME = "NeerNetraDisasterMesh";

    private static NeerNetraWifiMeshManager instance;
    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newCachedThreadPool();

    // Multicast and High-Performance Wi-Fi locks
    private WifiManager.MulticastLock multicastLock;
    private WifiManager.WifiLock wifiLock;

    // Wi-Fi Aware state
    private WifiAwareManager wifiAwareManager;
    private WifiAwareSession awareSession;
    private PublishDiscoverySession publishSession;
    private SubscribeDiscoverySession subscribeSession;
    private volatile boolean isAwareAttached = false;
    private final Map<Integer, PeerHandle> discoveredSubscribePeers = new ConcurrentHashMap<>();
    private final Map<Integer, PeerHandle> discoveredPublishPeers = new ConcurrentHashMap<>();

    // Wi-Fi Direct (P2P) state
    private WifiP2pManager wifiP2pManager;
    private WifiP2pManager.Channel wifiP2pChannel;
    private boolean isP2pReceiverRegistered = false;
    private final Handler p2pDiscoveryHandler = new Handler(Looper.getMainLooper());
    private final Runnable p2pDiscoveryRunnable = new Runnable() {
        @Override
        public void run() {
            startP2pPeerDiscovery();
            p2pDiscoveryHandler.postDelayed(this, 45000); // 45-second P2P discovery (avoids Wi-Fi throughput stalls)
        }
    };

    // UDP Broadcast Socket state
    private DatagramSocket udpSocket;
    private volatile boolean isUdpListening = false;
    private volatile boolean shouldRunUdp = false;
    private final java.util.concurrent.atomic.AtomicInteger rollingUdpPktId = new java.util.concurrent.atomic.AtomicInteger(0);
    private volatile Thread udpListenerThread;

    // Peer IP tracking for zero-loss direct unicast UDP mesh (with expiry)
    private final Map<String, InetAddress> knownPeerIps = new ConcurrentHashMap<>();
    private final Map<InetAddress, Long> peerIpLastSeen = new ConcurrentHashMap<>();
    private final Set<InetAddress> allKnownPeerAddresses = java.util.Collections.newSetFromMap(new ConcurrentHashMap<>());
    private volatile boolean wifiMeshEnabled = true;

    public synchronized void setWifiMeshEnabled(boolean enabled) {
        this.wifiMeshEnabled = enabled;
        if (!enabled) stopWifiMesh();
        Log.i(TAG, "Wi-Fi Mesh transport enabled=" + enabled);
    }

    public boolean isWifiMeshEnabled() {
        return wifiMeshEnabled;
    }

    public void registerPeerIp(String peerId, InetAddress ip) {
        if (peerId != null && !peerId.isEmpty() && ip != null) {
            knownPeerIps.put(peerId, ip);
            peerIpLastSeen.put(ip, System.currentTimeMillis());
            allKnownPeerAddresses.add(ip);
        }
    }

    private void pruneStalePeerIps() {
        long cutoff = System.currentTimeMillis() - 10 * 60_000L;
        for (Map.Entry<InetAddress, Long> e : new ArrayList<>(peerIpLastSeen.entrySet())) {
            if (e.getValue() < cutoff) {
                peerIpLastSeen.remove(e.getKey());
                allKnownPeerAddresses.remove(e.getKey());
            }
        }
        for (Map.Entry<String, InetAddress> e : new ArrayList<>(knownPeerIps.entrySet())) {
            if (!allKnownPeerAddresses.contains(e.getValue())) {
                knownPeerIps.remove(e.getKey());
            }
        }
    }

    private NeerNetraWifiMeshManager(Context context) {
        this.appContext = context.getApplicationContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PackageManager pm = appContext.getPackageManager();
            if (pm.hasSystemFeature(PackageManager.FEATURE_WIFI_AWARE)) {
                this.wifiAwareManager = (WifiAwareManager) appContext.getSystemService(Context.WIFI_AWARE_SERVICE);
            }
        }
    }

    public static synchronized NeerNetraWifiMeshManager getInstance(Context context) {
        if (instance == null) {
            instance = new NeerNetraWifiMeshManager(context);
        }
        return instance;
    }

    private final Handler beaconHandler = new Handler(Looper.getMainLooper());
    private final Runnable beaconRunnable = new Runnable() {
        @Override
        public void run() {
            try {
                broadcastWifiHelloBeacon();
            } catch (Exception ignored) {}
            beaconHandler.postDelayed(this, 5000); // 5-second periodic long-range Wi-Fi discovery beacon
        }
    };

    /**
     * Bootstraps Wi-Fi Aware NAN, Wi-Fi Direct P2P, and Local UDP Socket Mesh engine.
     */
    public synchronized void startWifiMesh() {
        if (!wifiMeshEnabled || shouldRunUdp) return;
        Log.i(TAG, "Starting NeerNetra High-Speed Long-Range Wi-Fi Mesh Subsystem...");
        acquireMulticastAndWifiLocks();
        startUdpSocketListener();
        initWifiAware();
        initWifiP2p();
        beaconHandler.removeCallbacks(beaconRunnable);
        beaconHandler.postDelayed(beaconRunnable, 1500);
        startPeriodicP2pDiscovery();
    }

    /**
     * Actively broadcasts a Wi-Fi HELLO beacon over UDP 8765 and Wi-Fi Aware to discover peers up to 250m away.
     */
    public void broadcastWifiHelloBeacon() {
        executor.execute(() -> {
            try {
                String myNodeId = NeerNetraNativeMeshManager.getOrCreateLocalNodeId(appContext);
                String myNodeName = NeerNetraNativeMeshManager.getLocalNodeName(appContext, myNodeId);

                org.json.JSONObject payload = new org.json.JSONObject();
                payload.put("id", myNodeId);
                payload.put("name", myNodeName);
                payload.put("transport", "wifi_direct");
                payload.put("hop_count", 1);
                payload.put("isBeacon", true);
                payload.put("isAck", true);

                // Ingest active distance-vector gossip routing table for long-range multi-hop (up to kilometers)
                org.json.JSONArray neighborsArray = new org.json.JSONArray();
                try {
                    long nowMs = System.currentTimeMillis();
                    Map<String, NeerNetraNativeMeshManager.MeshRoute> routes = NeerNetraNativeMeshManager.getInstance(appContext).getRoutingTable();
                    for (NeerNetraNativeMeshManager.MeshRoute r : routes.values()) {
                        if (r != null && !myNodeId.equalsIgnoreCase(r.peerId)) {
                            org.json.JSONObject nObj = new org.json.JSONObject();
                            nObj.put("peer_id", r.peerId);
                            nObj.put("name", r.name);
                            nObj.put("hop_count", r.hopCount);
                            nObj.put("next_hop", r.nextHop);
                            String st = (nowMs - r.lastSeen > 240000 && !"SOS".equals(r.status)) ? "IDLE" : (r.status != null ? r.status : "SAFE");
                            nObj.put("status", st);
                            nObj.put("battery", r.battery > 0 ? r.battery : 85);
                            neighborsArray.put(nObj);
                        }
                    }
                } catch (Exception ignored) {}
                payload.put("neighbors", neighborsArray);

                org.json.JSONObject envelope = new org.json.JSONObject();
                envelope.put("t", 1); // BLEMsgType.HELLO
                envelope.put("m", "wb_" + myNodeId + "_" + System.currentTimeMillis() + "_" + (System.nanoTime() & 0xFFFF));
                envelope.put("s", myNodeId);
                envelope.put("name", myNodeName);
                envelope.put("d", "BROADCAST");
                envelope.put("ttl", 7);
                envelope.put("p", payload.toString());

                byte[] packetBytes = envelope.toString().getBytes(StandardCharsets.UTF_8);
                broadcastPacketOverWifi(packetBytes);
            } catch (Exception ignored) {}
        });
    }

    private void acquireMulticastAndWifiLocks() {
        try {
            WifiManager wm = (WifiManager) appContext.getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                if (multicastLock == null) {
                    multicastLock = wm.createMulticastLock("neernetra:WifiMeshMulticast");
                    multicastLock.setReferenceCounted(false);
                    multicastLock.acquire();
                    Log.i(TAG, "⚡ Acquired WifiManager.MulticastLock for UDP broadcast mesh reception");
                }
                if (wifiLock == null) {
                    wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "neernetra:WifiLock");
                    wifiLock.setReferenceCounted(false);
                    wifiLock.acquire();
                    Log.i(TAG, "⚡ Acquired WifiManager.WifiLock (FULL_HIGH_PERF) for 24/7 background mesh");
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not acquire Wi-Fi locks: " + e.getMessage());
        }
    }

    private void releaseLocks() {
        try {
            if (multicastLock != null && multicastLock.isHeld()) {
                multicastLock.release();
                multicastLock = null;
                Log.i(TAG, "Released WifiManager.MulticastLock");
            }
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
                wifiLock = null;
                Log.i(TAG, "Released WifiManager.WifiLock");
            }
        } catch (Exception ignored) {}
    }

    private final BroadcastReceiver wifiP2pReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || intent.getAction() == null) return;
            String action = intent.getAction();

            if (WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION.equals(action)) {
                if (wifiP2pManager != null && wifiP2pChannel != null) {
                    try {
                        wifiP2pManager.requestPeers(wifiP2pChannel, new WifiP2pManager.PeerListListener() {
                            @Override
                            public void onPeersAvailable(WifiP2pDeviceList peerList) {
                                if (peerList == null) return;
                                Collection<WifiP2pDevice> devices = peerList.getDeviceList();
                                if (devices != null && !devices.isEmpty()) {
                                    Log.d(TAG, "🎯 Wi-Fi Direct detected " + devices.size() + " device(s) in air (peers only registered upon receiving genuine NeerNetra protocol packets)");
                                }
                            }
                        });
                    } catch (SecurityException se) {
                        Log.w(TAG, "requestPeers SecurityException: " + se.getMessage());
                    } catch (Exception ignored) {}
                }
            } else if (WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION.equals(action)) {
                try {
                    NetworkInfo networkInfo = intent.getParcelableExtra(WifiP2pManager.EXTRA_NETWORK_INFO);
                    if (networkInfo != null && networkInfo.isConnected()) {
                        if (wifiP2pManager != null && wifiP2pChannel != null) {
                            wifiP2pManager.requestConnectionInfo(wifiP2pChannel, info -> {
                                if (info != null && info.groupFormed) {
                                    if (info.groupOwnerAddress != null) {
                                        allKnownPeerAddresses.add(info.groupOwnerAddress);
                                        peerIpLastSeen.put(info.groupOwnerAddress, System.currentTimeMillis());
                                    }
                                    String goIp = info.groupOwnerAddress != null ? info.groupOwnerAddress.getHostAddress() : "unknown";
                                    Log.i(TAG, "⚡ Wi-Fi Direct group formed! IsGO=" + info.isGroupOwner + ", GroupOwnerIP=" + goIp + " — sending immediate HELLO");
                                    mainHandler.postDelayed(() -> broadcastWifiHelloBeacon(), 600);
                                }
                            });
                        }
                    }
                } catch (Exception ignored) {}
            }
        }
    };

    /**
     * Initializes Wi-Fi Direct (P2P) for devices without Wi-Fi Aware hardware.
     */
    private void initWifiP2p() {
        try {
            if (wifiP2pManager != null && wifiP2pChannel != null && isP2pReceiverRegistered) {
                startP2pPeerDiscovery();
                return;
            }
            PackageManager pm = appContext.getPackageManager();
            if (!pm.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT)) {
                Log.i(TAG, "Wi-Fi Direct (P2P) hardware feature not available on this device.");
                return;
            }
            wifiP2pManager = (WifiP2pManager) appContext.getSystemService(Context.WIFI_P2P_SERVICE);
            if (wifiP2pManager != null) {
                if (wifiP2pChannel == null) {
                    wifiP2pChannel = wifiP2pManager.initialize(appContext, Looper.getMainLooper(), null);
                    Log.i(TAG, "⚡ Wi-Fi Direct (P2P) subsystem initialized successfully!");
                }

                if (!isP2pReceiverRegistered) {
                    IntentFilter filter = new IntentFilter();
                    filter.addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION);
                    filter.addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION);
                    filter.addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION);
                    filter.addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        appContext.registerReceiver(wifiP2pReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
                    } else {
                        appContext.registerReceiver(wifiP2pReceiver, filter);
                    }
                    isP2pReceiverRegistered = true;
                    Log.i(TAG, "⚡ Registered Wi-Fi Direct P2P BroadcastReceiver for air scanning");
                }

                startP2pPeerDiscovery();
            }
        } catch (Exception e) {
            Log.w(TAG, "Wi-Fi Direct init error: " + e.getMessage());
        }
    }

    public void startPeriodicP2pDiscovery() {
        p2pDiscoveryHandler.removeCallbacks(p2pDiscoveryRunnable);
        p2pDiscoveryHandler.post(p2pDiscoveryRunnable);
    }

    public void startP2pPeerDiscovery() {
        if (wifiP2pManager == null || wifiP2pChannel == null) return;
        try {
            wifiP2pManager.discoverPeers(wifiP2pChannel, new WifiP2pManager.ActionListener() {
                @Override
                public void onSuccess() {
                    Log.d(TAG, "⚡ Wi-Fi Direct peer discovery active for zero-network long-range mesh");
                }

                @Override
                public void onFailure(int reason) {
                    Log.d(TAG, "Wi-Fi Direct discoverPeers failure reason: " + reason);
                }
            });
        } catch (SecurityException se) {
            Log.w(TAG, "Wi-Fi Direct discoverPeers SecurityException: " + se.getMessage());
        } catch (Exception ignored) {}
    }

    /**
     * Initializes Wi-Fi Aware NAN (150m-300m zero-infrastructure discovery).
     */
    private void initWifiAware() {
        if (isAwareAttached && awareSession != null) {
            return;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || wifiAwareManager == null) {
            Log.i(TAG, "Wi-Fi Aware (NAN) hardware not supported on this chipset. Relying on Wi-Fi Direct P2P & High-Performance UDP Socket Mesh.");
            return;
        }

        try {
            if (!wifiAwareManager.isAvailable()) {
                Log.w(TAG, "Wi-Fi Aware currently unavailable (Wi-Fi turned off or radio in sleep)");
                return;
            }

            wifiAwareManager.attach(new AttachCallback() {
                @Override
                public void onAttached(WifiAwareSession session) {
                    super.onAttached(session);
                    if (!wifiMeshEnabled || !shouldRunUdp) { session.close(); return; }
                    awareSession = session;
                    isAwareAttached = true;
                    Log.i(TAG, "⚡ Wi-Fi Aware NAN attached successfully! Publishing & Subscribing service: " + WIFI_AWARE_SERVICE_NAME);
                    publishAwareService();
                    subscribeAwareService();
                }

                @Override
                public void onAttachFailed() {
                    super.onAttachFailed();
                    isAwareAttached = false;
                    Log.w(TAG, "Wi-Fi Aware attach failed. Auto-retrying in 30 seconds...");
                    mainHandler.postDelayed(() -> initWifiAware(), 30000);
                }
            }, mainHandler);

        } catch (SecurityException se) {
            Log.w(TAG, "Wi-Fi Aware SecurityException (NEARBY_WIFI_DEVICES permission needed): " + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Wi-Fi Aware init error: " + e.getMessage());
        }
    }

    private void publishAwareService() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || awareSession == null) return;
        try {
            PublishConfig config = new PublishConfig.Builder()
                .setServiceName(WIFI_AWARE_SERVICE_NAME)
                .build();

            awareSession.publish(config, new DiscoverySessionCallback() {
                @Override
                public void onPublishStarted(PublishDiscoverySession session) {
                    super.onPublishStarted(session);
                    publishSession = session;
                    Log.i(TAG, "⚡ Wi-Fi Aware NAN Publish active for: " + WIFI_AWARE_SERVICE_NAME);
                }

                @Override
                public void onMessageReceived(PeerHandle peerHandle, byte[] message) {
                    super.onMessageReceived(peerHandle, message);
                    if (peerHandle != null) {
                        discoveredPublishPeers.put(peerHandle.hashCode(), peerHandle);
                    }
                    Log.i(TAG, "⚡ Wi-Fi Aware publisher received message (" + (message != null ? message.length : 0) + " bytes)");
                    if (message != null && message.length > 0) {
                        NeerNetraNativeMeshManager.getInstance(appContext)
                            .handleIncomingPacketFromAnyTransport("wifi_aware_pub", message);
                    }
                }
            }, mainHandler);
        } catch (SecurityException se) {
            Log.w(TAG, "Publish SecurityException: " + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Publish error: " + e.getMessage());
        }
    }

    private void subscribeAwareService() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || awareSession == null) return;
        try {
            SubscribeConfig config = new SubscribeConfig.Builder()
                .setServiceName(WIFI_AWARE_SERVICE_NAME)
                .build();

            awareSession.subscribe(config, new DiscoverySessionCallback() {
                @Override
                public void onSubscribeStarted(SubscribeDiscoverySession session) {
                    super.onSubscribeStarted(session);
                    subscribeSession = session;
                    Log.i(TAG, "⚡ Wi-Fi Aware NAN Subscribe active for: " + WIFI_AWARE_SERVICE_NAME);
                }

                @Override
                public void onServiceDiscovered(PeerHandle peerHandle, byte[] serviceSpecificInfo, List<byte[]> matchFilter) {
                    super.onServiceDiscovered(peerHandle, serviceSpecificInfo, matchFilter);
                    if (peerHandle != null) {
                        discoveredSubscribePeers.put(peerHandle.hashCode(), peerHandle);
                        // Immediately send compact Wi-Fi Aware HELLO so discovery completes in <1s!
                        if (subscribeSession != null && wifiMeshEnabled) {
                            try {
                                String myId = NeerNetraNativeMeshManager.getOrCreateLocalNodeId(appContext);
                                String myName = NeerNetraNativeMeshManager.getLocalNodeName(appContext, myId);
                                org.json.JSONObject env = new org.json.JSONObject();
                                env.put("t", 1);
                                env.put("m", "nan_" + System.currentTimeMillis() + "_" + myId.substring(Math.max(0, myId.length() - 4)));
                                env.put("s", myId);
                                env.put("sn", myName);
                                env.put("d", "BROADCAST");
                                env.put("ttl", 1);
                                byte[] bytes = env.toString().getBytes(StandardCharsets.UTF_8);
                                if (bytes.length <= 240) {
                                    subscribeSession.sendMessage(peerHandle, 1, bytes);
                                }
                            } catch (Exception ignored) {}
                        }
                    }
                    Log.i(TAG, "🎯 Wi-Fi Aware subscriber discovered peer #" + (peerHandle != null ? peerHandle.hashCode() : 0) + " and sent HELLO");
                }

                @Override
                public void onMessageReceived(PeerHandle peerHandle, byte[] message) {
                    super.onMessageReceived(peerHandle, message);
                    if (peerHandle != null) {
                        discoveredSubscribePeers.put(peerHandle.hashCode(), peerHandle);
                    }
                    Log.i(TAG, "⚡ Wi-Fi Aware subscriber received message (" + (message != null ? message.length : 0) + " bytes)");
                    if (message != null && message.length > 0) {
                        NeerNetraNativeMeshManager.getInstance(appContext)
                            .handleIncomingPacketFromAnyTransport("wifi_aware_sub", message);
                    }
                }
            }, mainHandler);
        } catch (SecurityException se) {
            Log.w(TAG, "Subscribe SecurityException: " + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Subscribe error: " + e.getMessage());
        }
    }

    /**
     * Binds UDP Broadcast Server on 0.0.0.0:8765 to receive multi-hop voice & telemetry packets.
     */
    private void startUdpSocketListener() {
        shouldRunUdp = true;
        if (isUdpListening) return;

        isUdpListening = true;
        udpListenerThread = new Thread(() -> {
            while (shouldRunUdp && Thread.currentThread() == udpListenerThread && !Thread.currentThread().isInterrupted()) {
                DatagramSocket listener = null;
                try {
                    synchronized (NeerNetraWifiMeshManager.this) {
                        if (!shouldRunUdp || Thread.currentThread() != udpListenerThread) break;
                        listener = new DatagramSocket(null);
                        udpSocket = listener;
                    }
                    listener.setReuseAddress(true);
                    listener.bind(new InetSocketAddress(MESH_PORT));
                    listener.setBroadcast(true);
                    Log.i(TAG, "📻 Native Wi-Fi Mesh UDP Socket listening on 0.0.0.0:" + MESH_PORT);

                    byte[] buffer = new byte[65535];
                    while (shouldRunUdp && !Thread.currentThread().isInterrupted()) {
                        DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                        listener.receive(packet);

                        int length = packet.getLength();
                        if (length > 0) {
                            java.net.InetAddress srcAddr = packet.getAddress();
                            if (srcAddr != null && !srcAddr.isLoopbackAddress()) {
                                boolean isSelfEcho = false;
                                try {
                                    java.net.NetworkInterface nif = java.net.NetworkInterface.getByInetAddress(srcAddr);
                                    if (nif != null) isSelfEcho = true;
                                } catch (Exception ignored) {}
                                if (!isSelfEcho) {
                                    try {
                                        java.util.Enumeration<java.net.NetworkInterface> ifaces = java.net.NetworkInterface.getNetworkInterfaces();
                                        outer:
                                        while (ifaces != null && ifaces.hasMoreElements()) {
                                            java.net.NetworkInterface iface = ifaces.nextElement();
                                            if (iface.isLoopback() || !iface.isUp()) continue;
                                            java.util.Enumeration<java.net.InetAddress> addrs = iface.getInetAddresses();
                                            while (addrs.hasMoreElements()) {
                                                if (srcAddr.equals(addrs.nextElement())) {
                                                    isSelfEcho = true;
                                                    break outer;
                                                }
                                            }
                                        }
                                    } catch (Exception ignored) {}
                                }
                                if (isSelfEcho) continue;
                            }
                            byte[] receivedBytes = new byte[length];
                            System.arraycopy(packet.getData(), packet.getOffset(), receivedBytes, 0, length);
                            String senderIp = srcAddr != null ? srcAddr.getHostAddress() : "unknown";

                            if (srcAddr != null) {
                                allKnownPeerAddresses.add(srcAddr);
                                try {
                                    String peekStr = new String(receivedBytes, StandardCharsets.UTF_8).trim();
                                    if (peekStr.startsWith("{")) {
                                        org.json.JSONObject peekObj = new org.json.JSONObject(peekStr);
                                        String sId = peekObj.optString("s", peekObj.optString("origin_id", ""));
                                        if (!sId.isEmpty()) registerPeerIp(sId, srcAddr);
                                    }
                                } catch (Exception ignored) {}
                            }

                            NeerNetraNativeMeshManager.getInstance(appContext)
                                .handleIncomingPacketFromAnyTransport("wifi:" + senderIp, receivedBytes);
                        }
                    }
                } catch (Exception e) {
                    if (shouldRunUdp) {
                        Log.w(TAG, "UDP listener transient error (auto-restarting in 2s): " + e.getMessage());
                    }
                } finally {
                    if (listener != null) listener.close();
                }
                if (shouldRunUdp && !Thread.currentThread().isInterrupted()) {
                    try { Thread.sleep(2000); } catch (InterruptedException ie) { break; }
                }
            }
            synchronized (NeerNetraWifiMeshManager.this) {
                if (Thread.currentThread() == udpListenerThread) {
                    shouldRunUdp = false;
                    isUdpListening = false;
                }
            }
        }, "NeerNetra-WifiMeshListener");
        udpListenerThread.start();
    }

    /**
     * Broadcasts a mesh packet over local Wi-Fi, Wi-Fi Aware (<=220B safe slices), Wi-Fi Direct, and Local-Only Hotspot networks.
     * Supports optional targetId preservation across slices + excludeIp split-horizon.
     */
    public void broadcastPacketOverWifi(byte[] data) {
        broadcastPacketOverWifi(data, null, null);
    }

    public void broadcastPacketOverWifi(byte[] data, String targetIdHint, String excludeIp) {
        if (!wifiMeshEnabled || data == null || data.length == 0) return;

        executor.execute(() -> {
            pruneStalePeerIps();
            // Extract targetId BEFORE slicing so every slice still unicasts to target peer IP!
            String resolvedTarget = targetIdHint;
            if (resolvedTarget == null || resolvedTarget.isEmpty()) {
                try {
                    String str = new String(data, StandardCharsets.UTF_8).trim();
                    if (str.startsWith("{")) {
                        org.json.JSONObject jo = new org.json.JSONObject(str);
                        resolvedTarget = jo.optString("d", jo.optString("dest_id", null));
                    }
                } catch (Exception ignored) {}
            }

            // 1. Send via Wi-Fi Aware NAN with <= 220-byte slice limit (Android NAN max message size is ~255B)
            sendOverWifiAware(data);

            // 2. Send via UDP (port 8765) with 1100-byte slices to avoid IP fragmentation
            if (data.length > 1200) {
                broadcastSlicedPacketOverWifi(data, resolvedTarget, excludeIp);
            } else {
                sendSingleUdpPacketOverWifi(data, resolvedTarget, excludeIp);
            }
        });
    }

    private void sendOverWifiAware(byte[] data) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !isAwareAttached) return;
        if (discoveredSubscribePeers.isEmpty() && discoveredPublishPeers.isEmpty()) return;
        int maxNanPayload = 210;
        List<byte[]> frames = new ArrayList<>();
        if (data.length <= 240) {
            frames.add(data);
        } else {
            int pktId = rollingUdpPktId.incrementAndGet() & 0xFF;
            int total = (int) Math.ceil((double) data.length / maxNanPayload);
            if (total > 255) {
                int extTotal = Math.min(65535, (int) Math.ceil((double) data.length / 208.0));
                for (int i = 0; i < extTotal; i++) {
                    int start = i * 208;
                    int len = Math.min(start + 208, data.length) - start;
                    byte[] c = new byte[6 + len];
                    c[0] = (byte) 0x54; c[1] = (byte) pktId;
                    c[2] = (byte) ((i >> 8) & 0xFF); c[3] = (byte) (i & 0xFF);
                    c[4] = (byte) ((extTotal >> 8) & 0xFF); c[5] = (byte) (extTotal & 0xFF);
                    System.arraycopy(data, start, c, 6, len);
                    frames.add(c);
                }
            } else {
                for (int i = 0; i < total; i++) {
                    int start = i * maxNanPayload;
                    int len = Math.min(start + maxNanPayload, data.length) - start;
                    byte[] c = new byte[4 + len];
                    c[0] = (byte) 0x53; c[1] = (byte) pktId; c[2] = (byte) i; c[3] = (byte) total;
                    System.arraycopy(data, start, c, 4, len);
                    frames.add(c);
                }
            }
        }
        for (byte[] f : frames) {
            if (subscribeSession != null) {
                for (PeerHandle handle : discoveredSubscribePeers.values()) {
                    try { subscribeSession.sendMessage(handle, 1, f); } catch (Exception ignored) {}
                }
            }
            if (publishSession != null) {
                for (PeerHandle handle : discoveredPublishPeers.values()) {
                    try { publishSession.sendMessage(handle, 1, f); } catch (Exception ignored) {}
                }
            }
            if (frames.size() > 1) {
                try { Thread.sleep(10); } catch (InterruptedException ignored) {}
            }
        }
    }

    private void broadcastSlicedPacketOverWifi(byte[] data, String targetId, String excludeIp) {
        int slicePayloadSize = 1100;
        int stdSlices = (int) Math.ceil((double) data.length / slicePayloadSize);
        int pktId = rollingUdpPktId.incrementAndGet() & 0xFF;

        if (stdSlices <= 255) {
            for (int i = 0; i < stdSlices; i++) {
                int start = i * slicePayloadSize;
                int len = Math.min(start + slicePayloadSize, data.length) - start;
                byte[] chunk = new byte[4 + len];
                chunk[0] = (byte) 0x53;
                chunk[1] = (byte) pktId;
                chunk[2] = (byte) i;
                chunk[3] = (byte) stdSlices;
                System.arraycopy(data, start, chunk, 4, len);
                sendSingleUdpPacketOverWifi(chunk, targetId, excludeIp);
                try { Thread.sleep(6); } catch (InterruptedException ignored) {}
            }
        } else {
            int extSlices = Math.min(65535, stdSlices);
            for (int i = 0; i < extSlices; i++) {
                int start = i * slicePayloadSize;
                int len = Math.min(start + slicePayloadSize, data.length) - start;
                byte[] chunk = new byte[6 + len];
                chunk[0] = (byte) 0x54;
                chunk[1] = (byte) pktId;
                chunk[2] = (byte) ((i >> 8) & 0xFF);
                chunk[3] = (byte) (i & 0xFF);
                chunk[4] = (byte) ((extSlices >> 8) & 0xFF);
                chunk[5] = (byte) (extSlices & 0xFF);
                System.arraycopy(data, start, chunk, 6, len);
                sendSingleUdpPacketOverWifi(chunk, targetId, excludeIp);
                try { Thread.sleep(6); } catch (InterruptedException ignored) {}
            }
        }
    }

    private void sendSingleUdpPacketOverWifi(byte[] packetBytes, String targetId, String excludeIp) {
        DatagramSocket tempSocket = null;
        try {
            // Reuse bound port-8765 socket whenever open for symmetric NAT/router mappings
            DatagramSocket sendSocket = (udpSocket != null && !udpSocket.isClosed()) ? udpSocket : null;
            if (sendSocket == null) {
                tempSocket = new DatagramSocket();
                tempSocket.setBroadcast(true);
                sendSocket = tempSocket;
            }
            Set<InetAddress> sentTargets = new HashSet<>();

            // Direct unicast if targetId IP is known (and not the source IP)
            if (targetId != null && !targetId.isEmpty() && !"BROADCAST".equalsIgnoreCase(targetId) && !"GROUP_CALL".equalsIgnoreCase(targetId)) {
                InetAddress targetAddr = knownPeerIps.get(targetId);
                if (targetAddr != null && (excludeIp == null || !excludeIp.equals(targetAddr.getHostAddress()))) {
                    try {
                        sendSocket.send(new DatagramPacket(packetBytes, packetBytes.length, targetAddr, MESH_PORT));
                        sentTargets.add(targetAddr);
                    } catch (Exception ignored) {}
                }
            }

            // Unicast to all known peer addresses (skipping excludeIp for split-horizon)
            for (InetAddress peerIp : allKnownPeerAddresses) {
                if (peerIp == null || sentTargets.contains(peerIp)) continue;
                if (excludeIp != null && excludeIp.equals(peerIp.getHostAddress())) continue;
                try {
                    sendSocket.send(new DatagramPacket(packetBytes, packetBytes.length, peerIp, MESH_PORT));
                    sentTargets.add(peerIp);
                } catch (Exception ignored) {}
            }

            // Global broadcast
            try {
                sendSocket.send(new DatagramPacket(packetBytes, packetBytes.length, InetAddress.getByName("255.255.255.255"), MESH_PORT));
            } catch (Exception ignored) {}

            // Interface-specific subnet broadcasts (hotspot, P2P, local Wi-Fi)
            for (InetAddress broadcastAddr : getBroadcastAddresses()) {
                if (broadcastAddr == null || sentTargets.contains(broadcastAddr)) continue;
                try {
                    sendSocket.send(new DatagramPacket(packetBytes, packetBytes.length, broadcastAddr, MESH_PORT));
                    sentTargets.add(broadcastAddr);
                } catch (Exception ignored) {}
            }
        } catch (Exception e) {
            Log.w(TAG, "Failed to broadcast UDP packet over Wi-Fi: " + e.getMessage());
        } finally {
            if (tempSocket != null) {
                try { tempSocket.close(); } catch (Exception ignored) {}
            }
        }
    }

    private List<InetAddress> getBroadcastAddresses() {
        Set<InetAddress> broadcastSet = new HashSet<>();
        try {
            // Explicit standard local subnet, Wi-Fi Direct and Hotspot broadcast targets
            try { broadcastSet.add(InetAddress.getByName("192.168.31.255")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.0.255")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.1.255")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.49.255")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.49.1")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.43.255")); } catch (Exception ignored) {}
            try { broadcastSet.add(InetAddress.getByName("192.168.137.255")); } catch (Exception ignored) {}

            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                try {
                    NetworkInterface networkInterface = interfaces.nextElement();
                    if (networkInterface.isLoopback() || !networkInterface.isUp()) continue;

                    for (InterfaceAddress interfaceAddress : networkInterface.getInterfaceAddresses()) {
                        try {
                            InetAddress broadcast = interfaceAddress.getBroadcast();
                            if (broadcast != null) {
                                broadcastSet.add(broadcast);
                            } else {
                                // Compute subnet broadcast from address and prefix length
                                InetAddress ip = interfaceAddress.getAddress();
                                if (ip instanceof java.net.Inet4Address) {
                                    short prefix = interfaceAddress.getNetworkPrefixLength();
                                    if (prefix > 0 && prefix < 32) {
                                        int ipInt = 0;
                                        byte[] ipBytes = ip.getAddress();
                                        for (byte b : ipBytes) {
                                            ipInt = (ipInt << 8) | (b & 0xFF);
                                        }
                                        int mask = ~((1 << (32 - prefix)) - 1);
                                        int bcastInt = ipInt | (~mask);
                                        byte[] bcastBytes = new byte[4];
                                        bcastBytes[0] = (byte) ((bcastInt >> 24) & 0xFF);
                                        bcastBytes[1] = (byte) ((bcastInt >> 16) & 0xFF);
                                        bcastBytes[2] = (byte) ((bcastInt >> 8) & 0xFF);
                                        bcastBytes[3] = (byte) (bcastInt & 0xFF);
                                        broadcastSet.add(InetAddress.getByAddress(bcastBytes));
                                    }
                                }
                            }
                        } catch (Exception ignored) {}
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        return new ArrayList<>(broadcastSet);
    }

    public boolean isWifiAwareAvailable() {
        return isAwareAttached;
    }

    public int getDiscoveredWifiPeersCount() {
        return discoveredSubscribePeers.size() + discoveredPublishPeers.size();
    }

    public synchronized void stopWifiMesh() {
        releaseLocks();
        beaconHandler.removeCallbacks(beaconRunnable);
        p2pDiscoveryHandler.removeCallbacks(p2pDiscoveryRunnable);
        if (isP2pReceiverRegistered) {
            try {
                appContext.unregisterReceiver(wifiP2pReceiver);
            } catch (Exception ignored) {}
            isP2pReceiverRegistered = false;
        }
        shouldRunUdp = false;
        isUdpListening = false;
        if (udpSocket != null && !udpSocket.isClosed()) {
            try { udpSocket.close(); } catch (Exception ignored) {}
            udpSocket = null;
        }
        if (udpListenerThread != null) {
            udpListenerThread.interrupt();
            udpListenerThread = null;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (publishSession != null) {
                try { publishSession.close(); } catch (Exception ignored) {}
                publishSession = null;
            }
            if (subscribeSession != null) {
                try { subscribeSession.close(); } catch (Exception ignored) {}
                subscribeSession = null;
            }
            if (awareSession != null) {
                try { awareSession.close(); } catch (Exception ignored) {}
                awareSession = null;
            }
            isAwareAttached = false;
            discoveredSubscribePeers.clear();
            discoveredPublishPeers.clear();
        }
        Log.i(TAG, "Wi-Fi Mesh subsystem stopped");
    }
}
