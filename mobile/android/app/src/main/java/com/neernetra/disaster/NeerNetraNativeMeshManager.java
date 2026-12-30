package com.neernetra.disaster;

import android.bluetooth.*;
import android.bluetooth.le.*;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.location.Location;
import android.location.LocationManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.util.Log;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.modules.core.DeviceEventManagerModule;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.GZIPInputStream;
import java.util.zip.GZIPOutputStream;

/**
 * NeerNetraNativeMeshManager
 * ==========================
 * BitChat-inspired Dual-Role (Central + Peripheral) 24/7 Native Mesh Engine.
 *
 * Key Guarantees:
 *  - Persistent unique local_node_id ("dev_" + 10 hex chars = 14 bytes) so legacy
 *    BLE primary advertising PDU stays strictly <= 29 bytes (<= 31 byte limit).
 *  - Scan response carries ONLY the 128-bit service UUID (18 bytes <= 31 byte limit).
 *  - Runs BOTH BluetoothGattServer (Peripheral) AND BluetoothGatt client pool (Central)
 *    natively inside NeerNetraMeshService so multi-hop relay works even when the RN app
 *    is killed, backgrounded, or locked.
 *  - Unified transport forwarding across connectedCentrals + connectedPeripherals +
 *    Wi-Fi Mesh (NAN / P2P / UDP 8765) with split-horizon exclusion, cycle checking,
 *    and 5-minute (2000-entry) deduplication cache.
 *  - Deterministic exact nodeId addressing for 1-to-1 calls (TTL 16 hops) and private
 *    voice bursts (TTL 12 hops) so intermediate relays forward silently and never ring.
 *  - Built-in offline 1/3rd sector quorum consensus engine for TREMOR_REPORT (t=12),
 *    COLLAPSE_REPORT (t=13), and QUORUM_ALERT (t=14, TTL 32) triggering location-scoped
 *    area-wide emergency call/siren alerts.
 */
public class NeerNetraNativeMeshManager {

    private static final String TAG = "NeerNetraMeshManager";
    private static final String PREFS_NAME = "NeerNetraPrefs";

    public static final UUID NEERNETRA_SERVICE_UUID =
        UUID.fromString("4E656572-4E65-7472-6100-000000000001");
    public static final UUID NEERNETRA_16BIT_UUID =
        UUID.fromString("00004E65-0000-1000-8000-00805F9B34FB");
    public static final UUID WRITE_CHAR_UUID =
        UUID.fromString("4E656572-4E65-7472-6100-000000000002");
    public static final UUID NOTIFY_CHAR_UUID =
        UUID.fromString("4E656572-4E65-7472-6100-000000000003");
    public static final UUID CLIENT_CONFIG_UUID =
        UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");

    public static final int MAX_HOP_COUNT = 32; // Covers 500-node 2D circle (~630m radius / ~1.26km diameter edge-to-edge)
    public static final int CALL_TTL = 32;
    public static final int VOICE_TTL = 24;
    public static final int SOS_CACHE_TTL = 40;
    public static final int MAX_CENTRAL_LINKS = 6;
    private static final int GOSSIP_MAX_NEIGHBORS = 24; // Keeps beacons <= ~3 KB even in 500-person crowds
    private static final long DEDUP_TTL_MS = 300_000L; // 5 minutes
    private static final int DEDUP_MAX_ENTRIES = 5000;
    private static final long ROUTE_MAX_AGE_MS = 600_000L; // 10 minutes
    private static final long WATCHDOG_TIMEOUT_MS = 350L;
    private static final int WATCHDOG_MAX_TIMEOUTS = 6;
    private static final long LANDSLIDE_WINDOW_MS = 15 * 60_000L; // 15 min (aligned with web backend!)
    private static final long COLLAPSE_WINDOW_MS = 2 * 60_000L; // 2 min
    private static final long QUORUM_COOLDOWN_MS = 5 * 60_000L; // 5 min alert cooldown
    private static final long ACK_FALLBACK_DELAY_MS = 1200L;
    private static final long OUTBOX_TTL_MS = 15 * 60_000L; // 15 min
    private static final int OUTBOX_MAX_ENTRIES = 50;
    private static final int MANAGED_FLOOD_K = 2; // Redundancy threshold (3 for life-safety SOS/QUORUM)

    // Disaster-Gated DTN Location Cache constants (sized for 500-1000 node 2D open-ground crowds)
    private static final String DTN_CACHE_FILENAME = "neernetra_mesh_cache.json";
    private static final int DTN_MAX_NODES = 1000;
    private static final long DTN_MAX_AGE_MS = 24 * 3600_000L; // 24 hours
    private static final long DTN_COOLDOWN_MS = 5 * 60_000L; // 5 minutes clean-internet disarm
    private static final long DTN_ZONE_DISASTER_EXPIRE_MS = 15 * 60_000L; // 15 min auto-expire
    private static final long DTN_MANUAL_EXPIRE_MS = 15 * 60_000L; // 15 min demo auto-expire
    private static final long DTN_OFFLINE_REFRESH_SEC = 180L; // Max 1 local snapshot per 3 min offline
    private static final int DTN_RATE_LIMIT_PER_NEIGHBOR = 600; // allows full 500-node flood sync while still bounding abuse
    private static final int DTN_BATTERY_LOW_PCT = 15;
    private static final long TRICKLE_IMIN_MS = 6_000L;
    private static final long TRICKLE_IMAX_MS = 120_000L;
    private static final int DTN_DIGEST_K = 2; // Suppress redundant matching digest when >= 2 neighbors match
    private static final int DTN_DELTA_BATCH_SIZE = 30;
    private static final int DTN_BUCKET_COUNT = 8;

    // Protocol packet types
    public static final int PKT_HELLO = 1;
    public static final int PKT_CHAT = 2;
    public static final int PKT_SOS = 3;
    public static final int PKT_SAFE = 4;
    public static final int PKT_ACK = 6;
    public static final int PKT_CALL_REQ = 7;
    public static final int PKT_CALL_ACCEPT = 8;
    public static final int PKT_CALL_DECLINE = 9;
    public static final int PKT_CALL_END = 10;
    public static final int PKT_VOICE_BURST = 11;
    public static final int PKT_TREMOR_REPORT = 12;
    public static final int PKT_COLLAPSE_REPORT = 13;
    public static final int PKT_QUORUM_ALERT = 14;
    public static final int PKT_CACHE_DIGEST = 15;
    public static final int PKT_CACHE_DELTA = 16;
    public static final int PKT_CACHE_ACK = 17;
    public static final int PKT_CACHE_CLEAR = 18;
    public static final int PKT_SILENT_WITNESS = 19;

    // Hybrid Phi-Accrual + SWIM Gone-Silent constants
    private static final double SILENT_PHI_LATE = 3.0;
    private static final double SILENT_PHI_TRIGGER = 5.5; // ~28-35s after steady 7s gossip
    private static final long SILENT_MIN_ELAPSED_MS = 25_000L; // floor prevents noisy BLE micro-drop false positives
    private static final double SILENT_SIGMA_FLOOR_MS = 3_500.0;
    private static final long SILENT_CLUSTER_WINDOW_MS = 15_000L;
    private static final long SILENT_SHOCK_WINDOW_MS = 20_000L;
    private static final double SILENT_CLUSTER_RADIUS_M = 100.0;
    private static final int SILENT_BATTERY_DEAD_PCT = 8;
    private static final int SILENT_HEALTHY_BAT_PCT = 15;

    public enum DtnState {
        NORMAL_OFF,
        ACTIVE_EMERGENCY_CACHE,
        UPLOADING_FLUSH,
        DRAINED_COOLDOWN
    }

    public static class DtnCacheEntry {
        public String id;
        public String nm;
        public double la;
        public double ln;
        public double acc;
        public long ts; // epoch seconds
        public int seq;
        public String st; // "SOS" | "SAFE" | "HELPING"
        public String sos; // reason/subtype e.g. "FLOOD", "MANUAL_DEMO", "QUORUM_COLLAPSE"
        public int bat;
        public int hop;
        public List<String> path = new ArrayList<>();
        public boolean ack;
        public boolean isStaleGps;
        // Zero-Trust Security Fields (ECDSA P-256 + Sybil PoW + optional sealed non-SOS GPS envelope)
        public String pub = "";
        public String sig = "";
        public String pow = "";
        public String sigStatus = "LEGACY_UNSIGNED"; // "VERIFIED" | "LEGACY_UNSIGNED" | "INVALID_SIG"
        public String epk = "";
        public String iv = "";
        public String ct = "";
        public String grid = "";

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("nm", nm != null ? nm : ("Citizen [" + idSuffix(id) + "]"));
                o.put("la", la);
                o.put("ln", ln);
                o.put("acc", acc);
                o.put("ts", ts);
                o.put("seq", seq);
                o.put("st", st != null ? st : "SAFE");
                if (sos != null && !sos.isEmpty()) o.put("sos", sos);
                o.put("bat", bat > 0 ? bat : 85);
                o.put("hop", hop);
                JSONArray pa = new JSONArray();
                for (String p : path) pa.put(p);
                o.put("path", pa);
                o.put("ack", ack);
                if (isStaleGps) o.put("is_stale_gps", true);
                if (pub != null && !pub.isEmpty()) o.put("pub", pub);
                if (sig != null && !sig.isEmpty()) o.put("sig", sig);
                if (pow != null && !pow.isEmpty()) o.put("pow", pow);
                if (sigStatus != null && !sigStatus.isEmpty()) o.put("sig_status", sigStatus);
                if (epk != null && !epk.isEmpty()) o.put("epk", epk);
                if (iv != null && !iv.isEmpty()) o.put("iv", iv);
                if (ct != null && !ct.isEmpty()) o.put("ct", ct);
                if (grid != null && !grid.isEmpty()) o.put("grid", grid);
            } catch (Exception ignored) {}
            return o;
        }

        public static DtnCacheEntry fromJson(JSONObject o) {
            if (o == null) return null;
            String id = o.optString("id", "").trim();
            if (id.isEmpty()) return null;
            DtnCacheEntry e = new DtnCacheEntry();
            e.id = id;
            e.nm = o.optString("nm", "Citizen [" + idSuffix(id) + "]");
            e.la = o.optDouble("la", 0.0);
            e.ln = o.optDouble("ln", 0.0);
            e.acc = o.optDouble("acc", 25.0);
            e.ts = o.optLong("ts", 0L);
            // Auto-convert millisecond timestamps if ever passed by JS
            if (e.ts > 10_000_000_000L) e.ts = e.ts / 1000L;
            e.seq = o.optInt("seq", 1);
            e.st = o.optString("st", "SAFE").toUpperCase(Locale.US);
            if (!"SOS".equals(e.st) && !"HELPING".equals(e.st)) e.st = "SAFE";
            e.sos = o.optString("sos", "");
            e.bat = o.optInt("bat", 85);
            e.hop = Math.max(0, o.optInt("hop", 0));
            JSONArray pa = o.optJSONArray("path");
            if (pa != null) {
                for (int i = 0; i < pa.length() && i < 24; i++) {
                    String s = pa.optString(i, "").trim();
                    if (!s.isEmpty()) e.path.add(s);
                }
            }
            e.ack = o.optBoolean("ack", false);
            e.isStaleGps = o.optBoolean("is_stale_gps", false);
            e.pub = o.optString("pub", "");
            e.sig = o.optString("sig", "");
            e.pow = o.optString("pow", "");
            e.sigStatus = o.optString("sig_status", (e.pub.isEmpty() && e.sig.isEmpty()) ? "LEGACY_UNSIGNED" : "VERIFIED");
            e.epk = o.optString("epk", "");
            e.iv = o.optString("iv", "");
            e.ct = o.optString("ct", "");
            e.grid = o.optString("grid", "");
            return e;
        }
    }

    // Hybrid Phi-Accrual + SWIM Peer Health & Gone-Silent Ledger structures
    private static class PeerHealth {
        String peerId;
        String name;
        long lastSeenMs;
        double lat;
        double lng;
        int lastBat = 85;
        int lastRssiDbm = -70;
        double rssiSlopeDb = 0.0;
        final List<Long> intervalsMs = new ArrayList<>();
        final List<Integer> rssiHistory = new ArrayList<>();
        boolean wasAlive = true;
        DtnCacheEntry lastSignedEntry;
    }

    public static class SilentLedgerEntry {
        public String victimId;
        public String victimName;
        public String cause; // BATTERY_DEAD | LEFT_RANGE | SUSPECT_SILENT | SILENT_CLUSTER
        public double lat;
        public double lng;
        public int lastBat;
        public int lastRssiDbm;
        public double rssiSlope;
        public double phi;
        public long lastSeenMs;
        public long detectedMs;
        public boolean shockCorroborated;
        public boolean simulated;
        public boolean uploaded;
        public final Set<String> witnesses = Collections.newSetFromMap(new ConcurrentHashMap<>());
        public JSONObject witnessClaimJson;
    }

    private static class OutboxEntry {
        String msgId;
        String targetId;
        int type;
        byte[] packetBytes;
        long createdAt;
    }

    private static NeerNetraNativeMeshManager instance;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService meshExecutor = Executors.newCachedThreadPool();

    private BluetoothManager bluetoothManager;
    private BluetoothAdapter bluetoothAdapter;
    private BluetoothGattServer gattServer;
    private BluetoothLeAdvertiser advertiser;
    private BluetoothGattCharacteristic notifyCharacteristic;
    private AdvertiseCallback activeFallbackCallback;

    // Peripheral role (centrals connected to our gattServer)
    private final List<BluetoothDevice> connectedCentrals = new ArrayList<>();
    private final Map<String, Integer> deviceMtus = new ConcurrentHashMap<>();
    private final Map<String, Queue<byte[]>> notificationQueues = new ConcurrentHashMap<>();
    private final Map<String, Boolean> isNotifying = new ConcurrentHashMap<>();
    private final Map<String, Runnable> notificationWatchdogs = new ConcurrentHashMap<>();
    private final Map<String, Integer> notificationTimeoutCounts = new ConcurrentHashMap<>();

    // Central role (peripherals we dialed as BluetoothGatt client)
    private final Map<String, BluetoothGatt> connectedPeripherals = new ConcurrentHashMap<>();
    private final Map<String, BluetoothGattCharacteristic> peripheralWriteChars = new ConcurrentHashMap<>();
    private final Map<String, Integer> peripheralMtus = new ConcurrentHashMap<>();
    private final Map<String, Boolean> peripheralReady = new ConcurrentHashMap<>();
    private final Map<String, Queue<byte[]>> peripheralWriteQueues = new ConcurrentHashMap<>();
    private final Map<String, Boolean> peripheralWriting = new ConcurrentHashMap<>();
    private final Map<String, Runnable> peripheralWriteWatchdogs = new ConcurrentHashMap<>();
    private final Map<String, Integer> peripheralWriteTimeoutCounts = new ConcurrentHashMap<>();
    private final Map<String, Long> peripheralConnectBackoff = new ConcurrentHashMap<>();
    private final Map<String, Integer> peripheralFailCounts = new ConcurrentHashMap<>();
    private final Map<String, Runnable> pendingReverseConnects = new ConcurrentHashMap<>();
    private final Map<String, Runnable> pendingMtuFallbacks = new ConcurrentHashMap<>();
    private final Map<String, Runnable> pendingCccdFallbacks = new ConcurrentHashMap<>();
    private final Set<String> pendingMacPeers = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final Map<String, String> macToNodeId = new ConcurrentHashMap<>();
    private final Map<String, String> nodeIdToMac = new ConcurrentHashMap<>();
    private volatile long lastTxTimestampMs = 0L;
    private volatile long lastRxTimestampMs = 0L;
    private volatile String lastTxStatus = "IDLE";
    private volatile String lastConnectError = "";

    private final AtomicInteger rollingPacketId = new AtomicInteger(0);

    // Slice reassembly (supports 0x53 standard <=255 slices & 0x54 extended <=65535 slices)
    private final Map<String, Map<Integer, byte[]>> incomingWriteBuffers = new ConcurrentHashMap<>();
    private final Map<String, Integer> incomingWriteTotals = new ConcurrentHashMap<>();
    private final Map<String, Long> incomingWriteTimestamps = new ConcurrentHashMap<>();
    private final Map<String, Long> nativePeerLastSeen = new ConcurrentHashMap<>();
    private final Map<String, Long> seenMessageIds = new ConcurrentHashMap<>();

    private BluetoothLeScanner nativeScanner;
    private ScanCallback nativeScanCallback;
    private volatile boolean isScanningNative = false;
    private volatile boolean isRunning = false;

    // Local GPS & Backend override
    private volatile double localLat = 0.0;
    private volatile double localLng = 0.0;
    private volatile double localGpsAcc = 20.0;
    private volatile boolean hasLocalGps = false;
    private volatile String backendGatewayUrl = "";
    private volatile boolean bleOnlyMode = false;
    private volatile int localBatteryPct = 85;

    // Directed next-hop ACK fallback timers + 15-min/50-pkt Store-and-Forward Outbox
    // + Meshtastic/Trickle Managed Flood suppression for 500-node 2D circles
    private final Map<String, Runnable> pendingAckFallbacks = new ConcurrentHashMap<>();
    private final ConcurrentLinkedQueue<OutboxEntry> outboxBuffer = new ConcurrentLinkedQueue<>();
    private final Map<String, Integer> peerRssiByMac = new ConcurrentHashMap<>();
    private final Map<String, Runnable> pendingManagedRelays = new ConcurrentHashMap<>();
    private final Map<String, AtomicInteger> relayHeardCounts = new ConcurrentHashMap<>();
    private final Map<String, Set<String>> relayHeardFromLinks = new ConcurrentHashMap<>();
    private final AtomicInteger gossipCursor = new AtomicInteger(0);
    private final AtomicInteger managedSuppressedCount = new AtomicInteger(0);

    // Disaster-Gated DTN Location Cache State Machine + RFC 6206 Trickle Timer
    private final ExecutorService dtnUploadExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean dtnUploadInFlight = new AtomicBoolean(false);
    private volatile DtnState dtnState = DtnState.NORMAL_OFF;
    private volatile boolean manualDisasterMode = false;
    private volatile long manualDisasterStartedMs = 0L;
    private volatile long dtnClearEpochMs = 0L;
    private volatile boolean zoneDisasterActive = false;
    private volatile String disasterReason = "";
    private volatile long disasterLastSignalMs = 0L;
    private volatile boolean hasValidatedInternet = true;
    private final AtomicInteger consecutiveUploadFailures = new AtomicInteger(0);
    private volatile long dtnNextUploadAllowedMs = 0L;
    private volatile long cleanInternetSinceMs = 0L;
    private volatile long lastDtnUploadAtMs = 0L;
    private volatile int lastDtnUploadedCount = 0;
    private volatile String lastDtnUploadError = "";
    private volatile String lastGatewayId = "";
    private volatile String lastWorkingGatewayUrl = "";
    private volatile int localDtnSeq = 0;
    private volatile long lastDigestSentMs = 0L;
    private volatile long dtnTrickleIntervalMs = TRICKLE_IMIN_MS;
    private final AtomicInteger dtnTrickleMatchCount = new AtomicInteger(0);
    private final AtomicInteger dtnTrickleSuppressedCount = new AtomicInteger(0);
    private final AtomicInteger rollingDtnMsgSeq = new AtomicInteger(0);
    private final Map<String, Long> lastDigestReplyByPeer = new ConcurrentHashMap<>();
    private final Map<String, Long> silencedAlertUntilByKey = new ConcurrentHashMap<>();
    private volatile String lastLocalDigestHash = "";
    private final Map<String, DtnCacheEntry> dtnCache = new ConcurrentHashMap<>();
    private final Map<String, long[]> neighborNewIdQuota = new ConcurrentHashMap<>();
    private final Set<String> activeSosIds = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final Object dtnFileLock = new Object();

    // Offline 1/3rd Sector Quorum State
    private static class SensorReportEntry {
        String reporterId;
        double lat;
        double lng;
        double value;
        long timestamp;
        int reportedActiveNodes;
        boolean simulated;
    }
    private final Map<String, Map<String, SensorReportEntry>> tremorReportsBySector = new ConcurrentHashMap<>();
    private final Map<String, Map<String, SensorReportEntry>> collapseReportsBySector = new ConcurrentHashMap<>();
    private final Map<String, Long> lastQuorumTriggerByKey = new ConcurrentHashMap<>();

    // Gone-Silent Survival Ledger State (Phi-Accrual + SWIM Witness)
    private final Map<String, PeerHealth> peerHealthMap = new ConcurrentHashMap<>();
    private final Map<String, SilentLedgerEntry> silentLedger = new ConcurrentHashMap<>();
    private final ExecutorService survivalUploadExecutor = Executors.newSingleThreadExecutor();
    private volatile long lastLocalShockMs = 0L;
    private volatile long lastSilentEvalRunMs = 0L;
    private volatile boolean selfIsolatedFlag = false;
    private volatile JSONObject cachedSignedHbJson = null;
    private volatile long cachedSignedHbAtMs = 0L;
    private volatile double cachedSignedHbLat = 0.0;
    private volatile double cachedSignedHbLng = 0.0;
    private volatile int cachedSignedHbBat = -1;
    private volatile String cachedSignedHbSt = "";
    private final Set<String> recoveredPeersPendingSync = Collections.newSetFromMap(new ConcurrentHashMap<>());

    // Routing table
    public static class MeshRoute {
        public String peerId;
        public String name;
        public int hopCount;
        public String nextHop;
        public long lastSeen;
        public double lat;
        public double lng;
        public int battery;
        public String status;
    }

    private final Map<String, MeshRoute> routingTable = new ConcurrentHashMap<>();

    // ── BT State Receiver ────────────────────────────────────────────────────
    private boolean btReceiverRegistered = false;
    private final android.content.BroadcastReceiver btStateReceiver = new android.content.BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            if (!BluetoothAdapter.ACTION_STATE_CHANGED.equals(intent.getAction())) return;
            int state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR);
            if (state == BluetoothAdapter.STATE_OFF || state == BluetoothAdapter.STATE_TURNING_OFF) {
                Log.i(TAG, "Bluetooth turning off — cleaning up GATT server + client pool");
                cleanupBleConnections();
                if (gattServer != null) {
                    try { gattServer.close(); } catch (Exception ignored) {}
                    gattServer = null;
                }
                notifyCharacteristic = null;
                isScanningNative = false;
            } else if (state == BluetoothAdapter.STATE_ON) {
                Log.i(TAG, "Bluetooth re-enabled — restarting dual-role BLE mesh engine");
                mainHandler.postDelayed(() -> {
                    if (gattServer != null) {
                        try { gattServer.close(); } catch (Exception ignored) {}
                        gattServer = null;
                    }
                    isRunning = false;
                    String nodeId = getOrCreateLocalNodeId(appContext);
                    startMeshEngine(getLocalNodeName(appContext, nodeId));
                }, 1500);
            }
        }
    };

    private final Runnable gossipRunnable = new Runnable() {
        @Override
        public void run() {
            if (isRunning) {
                broadcastGossipBeacon();
            }
            mainHandler.postDelayed(this, 7000);
        }
    };

    private final Runnable silentEvalRunnable = new Runnable() {
        @Override
        public void run() {
            if (isRunning) {
                try {
                    if (!peerHealthMap.isEmpty() || !silentLedger.isEmpty()) {
                        evaluateSilentPeers();
                    }
                } catch (Exception e) {
                    Log.w(TAG, "[GoneSilent] eval error: " + e.getMessage());
                }
            }
            mainHandler.postDelayed(this, 6_000L);
        }
    };

    private final Runnable maintenanceRunnable = new Runnable() {
        @Override
        public void run() {
            if (isRunning) {
                pruneExpiredState();
                pruneOutboxBuffer();
                pruneDtnCache();
                evaluateDtnState();
                if (!isScanningNative && bluetoothAdapter != null && bluetoothAdapter.isEnabled()) {
                    startNativeScanning();
                }
            }
            mainHandler.postDelayed(this, 60_000L);
        }
    };

    private final Runnable dtnDigestRunnable = new Runnable() {
        @Override
        public void run() {
            long minI = localBatteryPct < DTN_BATTERY_LOW_PCT ? 60_000L : TRICKLE_IMIN_MS;
            boolean hasDirty = hasDirtyDtnEntries();
            // Cap Trickle max interval to 15s while dirty entries are still waiting for a gateway!
            long maxI = hasDirty ? Math.min(15_000L, TRICKLE_IMAX_MS) : TRICKLE_IMAX_MS;
            long curI = Math.max(minI, Math.min(maxI, dtnTrickleIntervalMs));
            if (isRunning) {
                try {
                    refreshBatteryPct();
                    refreshConnectivitySnapshot();
                    evaluateDtnState();
                    // Auto-retry pending uploads whenever reachable & outside failure backoff window
                    if (hasDirty && hasReachableNetworkForUpload() && !dtnUploadInFlight.get()
                            && System.currentTimeMillis() >= dtnNextUploadAllowedMs) {
                        flushDtnCacheNow();
                    }
                    // RFC 6206 Trickle: emit CACHE_DIGEST ONLY while truly caching offline OR holding dirty unsynced entries!
                    if (hasDirty || (dtnState == DtnState.ACTIVE_EMERGENCY_CACHE && !hasValidatedInternet && isZoneDisasterEffective())) {
                        if (isZoneDisasterEffective() && !hasValidatedInternet) {
                            recordLocalDtnSnapshotInternal(false, disasterReason.isEmpty() ? "FLOOD_ZONE" : disasterReason, localGpsAcc, false);
                        }
                        if (dtnTrickleMatchCount.get() >= DTN_DIGEST_K) {
                            dtnTrickleSuppressedCount.incrementAndGet();
                            dtnTrickleIntervalMs = Math.min(maxI, curI * 2L);
                            dtnTrickleMatchCount.set(0);
                        } else {
                            sendCacheDigest(null);
                            dtnTrickleIntervalMs = Math.min(maxI, curI * 2L);
                        }
                    } else {
                        dtnTrickleIntervalMs = minI;
                        dtnTrickleMatchCount.set(0);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "dtnDigestRunnable error: " + e.getMessage());
                }
            }
            // Schedule in [I/2, I] per RFC 6206 to avoid synchronized 500-node spikes
            long nextDelay = Math.max(3_000L, (curI / 2L) + SECURE_RANDOM.nextInt((int) Math.max(1000L, curI / 2L)));
            mainHandler.postDelayed(this, nextDelay);
        }
    };

    // ── Persistent Unique Node ID ────────────────────────────────────────────
    public static synchronized String getOrCreateLocalNodeId(Context context) {
        if (context == null) return "dev_0000000000";
        SharedPreferences sp = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String existing = sp.getString("local_node_id", "");
        if (existing != null) {
            existing = existing.trim();
        }
        // Reject blank or legacy collision-prone "dev_node_<MODEL>" IDs
        String legacyModelId = "dev_node_" + Build.MODEL.replaceAll("[^a-zA-Z0-9]", "");
        if (existing == null || existing.isEmpty() || existing.equalsIgnoreCase(legacyModelId)
                || isRawMacAddress(existing) || existing.length() < 8) {
            byte[] rand = new byte[5]; // 10 hex chars -> "dev_" + 10 = 14 chars (fits 29-byte legacy adv!)
            SECURE_RANDOM.nextBytes(rand);
            StringBuilder sb = new StringBuilder("dev_");
            for (byte b : rand) {
                sb.append(String.format(Locale.US, "%02x", b & 0xFF));
            }
            existing = sb.toString();
            sp.edit().putString("local_node_id", existing).commit();
            Log.i(TAG, "Generated persistent unique local_node_id: " + existing);
        }
        return existing;
    }

    public static String getLocalNodeName(Context context, String nodeId) {
        if (context == null) return "Citizen [" + idSuffix(nodeId) + "]";
        SharedPreferences sp = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String name = sp.getString("local_node_name", "");
        if (name == null || name.trim().isEmpty() || "NeerNetra-Node".equalsIgnoreCase(name.trim())) {
            return "Citizen [" + idSuffix(nodeId) + "]";
        }
        return name.trim();
    }

    private static String idSuffix(String id) {
        if (id == null || id.isEmpty()) return "NODE";
        String clean = id.replace(":", "");
        return clean.length() >= 4 ? clean.substring(clean.length() - 4) : clean;
    }

    private static boolean isDefaultGenericName(String name) {
        if (name == null || name.trim().isEmpty()) return true;
        String lower = name.trim().toLowerCase(Locale.US);
        return lower.equals("neernetra-node") || lower.equals("citizen") || lower.equals("citizen node")
                || lower.equals("nearby citizen") || lower.startsWith("citizen [") || lower.startsWith("citizen_");
    }

    public static boolean isTestOrSimulatedPeer(String id, String name) {
        if ((id == null || id.trim().isEmpty()) && (name == null || name.trim().isEmpty())) return true;
        String idL = id != null ? id.trim().toLowerCase(Locale.US) : "";
        String nmL = name != null ? name.trim().toLowerCase(Locale.US) : "";
        String s = idL + " " + nmL;
        return idL.startsWith("mock_") || idL.startsWith("test_") || idL.startsWith("sim_")
                || idL.startsWith("dummy_") || idL.startsWith("fake_") || idL.startsWith("seed_")
                || idL.startsWith("cloud_device") || idL.equals("dev_priyanshu_phone")
                || idL.equals("dev_ramesh_kumar") || idL.equals("dev_katy_fuller") || idL.equals("dev_anita_sharma")
                || s.contains("test node") || s.contains("synthetic") || s.contains("hp-i5")
                || s.contains("priyanshu (citizen node 01)");
    }

    public static boolean isRawMacAddress(String id) {
        return id != null && id.trim().matches("^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$");
    }

    public static boolean isWithinMeters(double lat1, double lng1, double lat2, double lng2, double radiusM) {
        final double R = 6371000.0;
        double dLat = Math.toRadians(lat2 - lat1);
        double dLng = Math.toRadians(lng2 - lng1);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
                * Math.sin(dLng / 2) * Math.sin(dLng / 2);
        double c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return (R * c) <= radiusM;
    }

    public static int computePrimaryAdvBytes(byte[] mfrData) {
        // Flags (3) + 16-bit Service UUID (4) + Manufacturer header (4 + len)
        return 3 + 4 + (mfrData != null ? (4 + mfrData.length) : 0);
    }

    // ── Singleton Lifecycle ──────────────────────────────────────────────────
    private NeerNetraNativeMeshManager(Context context) {
        this.appContext = context.getApplicationContext();
        this.bluetoothManager = (BluetoothManager) appContext.getSystemService(Context.BLUETOOTH_SERVICE);
        if (bluetoothManager != null) {
            this.bluetoothAdapter = bluetoothManager.getAdapter();
        }
        // Guarantee persistent unique ID exists from boot
        getOrCreateLocalNodeId(appContext);
        SharedPreferences sp = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.backendGatewayUrl = sp.getString("backend_gateway_url", "");
        this.bleOnlyMode = sp.getBoolean("ble_only_mode", false);
        this.dtnClearEpochMs = sp.getLong("dtn_clear_epoch_ms", 0L);
        long savedManualAt = sp.getLong("manual_disaster_started_ms", 0L);
        boolean savedManual = sp.getBoolean("manual_disaster_cache_mode", false);
        long nowBoot = System.currentTimeMillis();
        // Never leave demo/manual caching permanently stuck across app restarts!
        if (savedManual && savedManualAt > 0L && (nowBoot - savedManualAt) < DTN_MANUAL_EXPIRE_MS) {
            this.manualDisasterMode = true;
            this.manualDisasterStartedMs = savedManualAt;
            this.disasterReason = "MANUAL_DEMO";
            this.disasterLastSignalMs = savedManualAt;
        } else {
            this.manualDisasterMode = false;
            this.manualDisasterStartedMs = 0L;
            if (savedManual) {
                sp.edit().putBoolean("manual_disaster_cache_mode", false).putLong("manual_disaster_started_ms", 0L).apply();
            }
        }
        this.localDtnSeq = sp.getInt("local_dtn_seq", 0);
        this.localGpsAcc = Double.parseDouble(sp.getString("last_gps_acc", "20.0"));
        String savedLat = sp.getString("last_gps_lat", null);
        String savedLng = sp.getString("last_gps_lng", null);
        if (savedLat != null && savedLng != null) {
            try {
                this.localLat = Double.parseDouble(savedLat);
                this.localLng = Double.parseDouble(savedLng);
                this.hasLocalGps = (Math.abs(this.localLat) > 0.001 || Math.abs(this.localLng) > 0.001);
            } catch (Exception ignored) {}
        }
        refreshBatteryPct();
        refreshConnectivitySnapshot();
        loadRoutingTableFromStorage();
        loadDtnCacheFromDisk();
        evaluateDtnState();
        // Ensure Wi-Fi mesh respects persisted BLE-Only Demo preference on boot
        try {
            NeerNetraWifiMeshManager.getInstance(appContext).setWifiMeshEnabled(!this.bleOnlyMode);
        } catch (Exception ignored) {}
    }

    public static synchronized NeerNetraNativeMeshManager getInstance(Context context) {
        if (instance == null) {
            instance = new NeerNetraNativeMeshManager(context);
        }
        return instance;
    }

    public void setLocalLocation(double lat, double lng) {
        setLocalLocation(lat, lng, 20.0);
    }

    public void setLocalLocation(double lat, double lng, double accuracyM) {
        if (Double.isNaN(lat) || Double.isNaN(lng) || (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001)) return;
        if (Math.abs(lat) > 90.0 || Math.abs(lng) > 180.0) return;
        double safeAcc = (Double.isNaN(accuracyM) || accuracyM <= 0) ? 20.0 : accuracyM;
        // Preserve valid non-zero fix if an indoor jump reports accuracy > 250m
        if (this.hasLocalGps && safeAcc > 250.0 && this.localGpsAcc <= 250.0) {
            return;
        }
        this.localLat = lat;
        this.localLng = lng;
        this.localGpsAcc = safeAcc;
        this.hasLocalGps = true;
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString("last_gps_lat", String.valueOf(lat))
                .putString("last_gps_lng", String.valueOf(lng))
                .putString("last_gps_acc", String.valueOf(safeAcc))
                .apply();
        } catch (Exception ignored) {}
        if (isZoneDisasterEffective() && !hasValidatedInternet) {
            recordLocalDtnSnapshotInternal(false, disasterReason.isEmpty() ? "FLOOD_ZONE" : disasterReason, safeAcc, false);
        }
    }

    public synchronized void setBleOnlyMode(boolean enabled) {
        this.bleOnlyMode = enabled;
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putBoolean("ble_only_mode", enabled).apply();
        } catch (Exception ignored) {}
        try {
            NeerNetraWifiMeshManager.getInstance(appContext).setWifiMeshEnabled(!enabled);
        } catch (Exception e) {
            Log.w(TAG, "setBleOnlyMode wifi toggle error: " + e.getMessage());
        }
        Log.i(TAG, "BLE-Only Mode set to " + enabled + " (Wi-Fi mesh " + (enabled ? "DISABLED" : "ENABLED") + ")");
        emitDtnCacheUpdated();
    }

    public boolean isBleOnlyMode() {
        return bleOnlyMode;
    }

    public boolean isLeCodedPhySupported() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && bluetoothAdapter != null) {
            try {
                return bluetoothAdapter.isLeCodedPhySupported();
            } catch (Exception ignored) {}
        }
        return false;
    }

    public void refreshBatteryPct() {
        try {
            IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
            Intent bat = appContext.registerReceiver(null, filter);
            if (bat != null) {
                int level = bat.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = bat.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                if (level >= 0 && scale > 0) {
                    localBatteryPct = Math.max(1, Math.min(100, (level * 100) / scale));
                }
            }
        } catch (Exception ignored) {}
    }

    public void setBatteryPct(int pct) {
        if (pct >= 1 && pct <= 100) {
            this.localBatteryPct = pct;
        }
    }

    private volatile boolean hasReachableNetwork = false;

    private void refreshConnectivitySnapshot() {
        try {
            ConnectivityManager cm = (ConnectivityManager) appContext.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Network active = cm.getActiveNetwork();
                NetworkCapabilities caps = active != null ? cm.getNetworkCapabilities(active) : null;
                boolean reachable = caps != null && (
                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                );
                boolean validated = caps != null
                        && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
                this.hasReachableNetwork = reachable;
                this.hasValidatedInternet = validated;
                if (validated && this.cleanInternetSinceMs == 0L) {
                    this.cleanInternetSinceMs = System.currentTimeMillis();
                }
            }
        } catch (Exception ignored) {}
    }

    private boolean hasReachableNetworkForUpload() {
        return hasValidatedInternet || hasReachableNetwork;
    }

    public double[] getLocalLocation() {
        return new double[]{ localLat, localLng, hasLocalGps ? 1.0 : 0.0 };
    }

    public void setBackendGatewayUrl(String url) {
        if (url == null) return;
        this.backendGatewayUrl = url.trim();
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putString("backend_gateway_url", this.backendGatewayUrl).apply();
        } catch (Exception ignored) {}
    }

    public String getBackendGatewayUrl() {
        return backendGatewayUrl;
    }

    public boolean isNativeDualRoleActive() {
        return isRunning;
    }

    public int getConnectedLinkCount() {
        int cCount;
        synchronized (connectedCentrals) {
            cCount = connectedCentrals.size();
        }
        return cCount + connectedPeripherals.size();
    }

    // ── Routing Table Operations ─────────────────────────────────────────────
    public Map<String, MeshRoute> getRoutingTable() {
        Map<String, MeshRoute> clean = new ConcurrentHashMap<>();
        String myNodeId = getOrCreateLocalNodeId(appContext);
        long now = System.currentTimeMillis();
        for (Map.Entry<String, MeshRoute> entry : routingTable.entrySet()) {
            MeshRoute r = entry.getValue();
            if (r == null) continue;
            if (isRawMacAddress(entry.getKey()) || isRawMacAddress(r.peerId)) continue;
            if (entry.getKey().equalsIgnoreCase(myNodeId) || (r.peerId != null && r.peerId.equalsIgnoreCase(myNodeId))) continue;
            if (isTestOrSimulatedPeer(entry.getKey(), r.name)) continue;
            if (r.hopCount > MAX_HOP_COUNT) continue;
            if (now - r.lastSeen > ROUTE_MAX_AGE_MS) continue;
            clean.put(entry.getKey(), r);
        }
        return clean;
    }

    public synchronized void registerDiscoveredPeer(String peerId, String name, int rssi, int hopCount, int distanceMeters, String transport) {
        if (peerId == null || peerId.isEmpty() || isRawMacAddress(peerId) || isTestOrSimulatedPeer(peerId, name)) return;
        if (hopCount > MAX_HOP_COUNT) return;
        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (peerId.equalsIgnoreCase(myNodeId)) return;

        long now = System.currentTimeMillis();
        MeshRoute route = routingTable.get(peerId);
        if (route == null) route = new MeshRoute();
        route.peerId = peerId;
        if (name != null && !name.isEmpty() && (!isDefaultGenericName(name) || route.name == null || isDefaultGenericName(route.name))) {
            route.name = name;
        } else if (route.name == null || route.name.isEmpty()) {
            route.name = "Citizen [" + idSuffix(peerId) + "]";
        }
        if (route.hopCount <= 0 || hopCount <= route.hopCount || now - route.lastSeen > 120_000L) {
            route.hopCount = Math.max(1, hopCount);
            route.nextHop = peerId;
        }
        route.lastSeen = now;
        if (route.status == null || "IDLE".equals(route.status)) route.status = "SAFE";
        routingTable.put(peerId, route);
        persistRoutingTable();

        emitPeerFound(peerId, route.name, rssi, route.hopCount, distanceMeters, null, transport != null ? transport : "wifi_direct");
        // Flush any store-and-forward packets & emergency DTN digest on newly discovered peer
        flushOutboxForNewLink(peerId);
        if (dtnState == DtnState.ACTIVE_EMERGENCY_CACHE || hasDirtySosEntries()) {
            sendCacheDigest(peerId);
        }
    }

    public synchronized void clearTestPeers() {
        long now = System.currentTimeMillis();
        String myNodeId = getOrCreateLocalNodeId(appContext);
        Iterator<Map.Entry<String, MeshRoute>> it = routingTable.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, MeshRoute> entry = it.next();
            MeshRoute r = entry.getValue();
            boolean isSelf = entry.getKey().equalsIgnoreCase(myNodeId) || (r != null && r.peerId != null && r.peerId.equalsIgnoreCase(myNodeId));
            if (r == null || isSelf || isRawMacAddress(entry.getKey()) || isRawMacAddress(r.peerId)
                    || isTestOrSimulatedPeer(entry.getKey(), r.name) || r.hopCount > MAX_HOP_COUNT
                    || (now - r.lastSeen > ROUTE_MAX_AGE_MS)) {
                it.remove();
            }
        }
        persistRoutingTable();
    }

    public synchronized void clearAllPeers() {
        routingTable.clear();
        nativePeerLastSeen.clear();
        seenMessageIds.clear();
        macToNodeId.clear();
        nodeIdToMac.clear();
        pendingMacPeers.clear();
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putString("persistent_routing_table", "[]").commit();
        } catch (Exception ignored) {}
        Log.i(TAG, "Cleared all peers from routing table and storage");
    }

    public synchronized void persistRoutingTable() {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            long now = System.currentTimeMillis();
            JSONArray array = new JSONArray();
            for (MeshRoute r : routingTable.values()) {
                if (r == null || r.peerId == null || isRawMacAddress(r.peerId)) continue;
                if (r.peerId.equalsIgnoreCase(myNodeId)) continue;
                if (isTestOrSimulatedPeer(r.peerId, r.name)) continue;
                if (r.hopCount > MAX_HOP_COUNT || (now - r.lastSeen > ROUTE_MAX_AGE_MS)) continue;
                JSONObject obj = new JSONObject();
                obj.put("peerId", r.peerId);
                obj.put("name", r.name);
                obj.put("hopCount", r.hopCount);
                obj.put("nextHop", r.nextHop);
                obj.put("lastSeen", r.lastSeen);
                obj.put("lat", r.lat);
                obj.put("lng", r.lng);
                obj.put("battery", r.battery);
                obj.put("status", r.status);
                array.put(obj);
            }
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putString("persistent_routing_table", array.toString()).apply();
        } catch (Exception e) {
            Log.w(TAG, "persistRoutingTable error: " + e.getMessage());
        }
    }

    private void loadRoutingTableFromStorage() {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            String raw = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .getString("persistent_routing_table", null);
            if (raw == null || raw.trim().isEmpty()) return;
            JSONArray array = new JSONArray(raw);
            long now = System.currentTimeMillis();
            for (int i = 0; i < array.length(); i++) {
                JSONObject obj = array.optJSONObject(i);
                if (obj == null) continue;
                String peerId = obj.optString("peerId", "");
                String name = obj.optString("name", "Citizen [" + idSuffix(peerId) + "]");
                if (peerId.isEmpty() || isRawMacAddress(peerId) || peerId.equalsIgnoreCase(myNodeId)) continue;
                if (isTestOrSimulatedPeer(peerId, name)) continue;
                int hopCount = obj.optInt("hopCount", 1);
                if (hopCount > MAX_HOP_COUNT) continue;
                long lastSeen = obj.optLong("lastSeen", now);
                if (now - lastSeen > ROUTE_MAX_AGE_MS) continue;
                MeshRoute r = new MeshRoute();
                r.peerId = peerId;
                r.name = name;
                r.hopCount = hopCount;
                r.nextHop = obj.optString("nextHop", peerId);
                r.lastSeen = lastSeen;
                r.lat = obj.optDouble("lat", 0.0);
                r.lng = obj.optDouble("lng", 0.0);
                r.battery = obj.optInt("battery", 85);
                String st = obj.optString("status", "SAFE");
                if (now - r.lastSeen > 60_000L && !"SOS".equals(st)) st = "IDLE";
                r.status = st;
                routingTable.put(peerId, r);
            }
            Log.i(TAG, "Loaded " + routingTable.size() + " genuine persistent routes");
        } catch (Exception e) {
            Log.w(TAG, "loadRoutingTableFromStorage error: " + e.getMessage());
        }
    }

    // ── Engine Startup / Shutdown ────────────────────────────────────────────
    public synchronized boolean startMeshEngine(String deviceName) {
        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (deviceName != null && !deviceName.trim().isEmpty() && !isDefaultGenericName(deviceName)) {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putString("local_node_name", deviceName.trim()).apply();
        }
        String effectiveName = getLocalNodeName(appContext, myNodeId);

        if (!btReceiverRegistered) {
            try {
                appContext.registerReceiver(btStateReceiver, new android.content.IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED));
                btReceiverRegistered = true;
            } catch (Exception ignored) {}
        }

        // Keep Wi-Fi Mesh Subsystem running unless user toggled BLE-Only Demo Mode
        if (!bleOnlyMode) {
            try {
                NeerNetraWifiMeshManager.getInstance(appContext).setWifiMeshEnabled(true);
                if (!bleOnlyMode) {
                NeerNetraWifiMeshManager.getInstance(appContext).startWifiMesh();
            }
            } catch (Exception ignored) {}
        } else {
            try {
                NeerNetraWifiMeshManager.getInstance(appContext).setWifiMeshEnabled(false);
            } catch (Exception ignored) {}
        }

        if (isRunning && gattServer != null) {
            if (!isScanningNative) {
                startNativeScanning();
            }
            return true;
        }

        try {
            if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) {
                Log.i(TAG, "Bluetooth off — running Wi-Fi Direct/UDP mesh mode (bleOnly=" + bleOnlyMode + ")");
                isRunning = true;
                mainHandler.removeCallbacks(gossipRunnable);
                mainHandler.postDelayed(gossipRunnable, 3000);
                mainHandler.removeCallbacks(maintenanceRunnable);
                mainHandler.postDelayed(maintenanceRunnable, 60_000L);
                mainHandler.removeCallbacks(dtnDigestRunnable);
                mainHandler.postDelayed(dtnDigestRunnable, 5000L);
                mainHandler.removeCallbacks(silentEvalRunnable);
                mainHandler.postDelayed(silentEvalRunnable, 8000L);
                return true;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    Log.w(TAG, "BLUETOOTH_CONNECT pending — retrying in 4s");
                    isRunning = true;
                    mainHandler.removeCallbacks(gossipRunnable);
                    mainHandler.postDelayed(gossipRunnable, 3000);
                    mainHandler.postDelayed(() -> startMeshEngine(effectiveName), 4000);
                    return true;
                }
            }

            // 1. Host BluetoothGattServer (Peripheral role)
            gattServer = bluetoothManager.openGattServer(appContext, gattServerCallback);
            if (gattServer == null) {
                Log.e(TAG, "openGattServer returned null");
                return false;
            }

            BluetoothGattService service = new BluetoothGattService(
                NEERNETRA_SERVICE_UUID,
                BluetoothGattService.SERVICE_TYPE_PRIMARY
            );
            BluetoothGattCharacteristic writeChar = new BluetoothGattCharacteristic(
                WRITE_CHAR_UUID,
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE | BluetoothGattCharacteristic.PROPERTY_WRITE,
                BluetoothGattCharacteristic.PERMISSION_WRITE
            );
            notifyCharacteristic = new BluetoothGattCharacteristic(
                NOTIFY_CHAR_UUID,
                BluetoothGattCharacteristic.PROPERTY_NOTIFY | BluetoothGattCharacteristic.PROPERTY_INDICATE,
                BluetoothGattCharacteristic.PERMISSION_READ
            );
            BluetoothGattDescriptor cccd = new BluetoothGattDescriptor(
                CLIENT_CONFIG_UUID,
                BluetoothGattDescriptor.PERMISSION_READ | BluetoothGattDescriptor.PERMISSION_WRITE
            );
            cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
            notifyCharacteristic.addDescriptor(cccd);
            service.addCharacteristic(writeChar);
            service.addCharacteristic(notifyCharacteristic);
            gattServer.addService(service);

            // 2. Start compliant <= 31-byte BLE Advertising
            startAdvertising(effectiveName);

            // 3. Start native BLE background scanner (drives Central auto-connect!)
            startNativeScanning();

            mainHandler.removeCallbacks(gossipRunnable);
            mainHandler.postDelayed(gossipRunnable, 2500);
            mainHandler.removeCallbacks(maintenanceRunnable);
            mainHandler.postDelayed(maintenanceRunnable, 60_000L);
            mainHandler.removeCallbacks(dtnDigestRunnable);
            mainHandler.postDelayed(dtnDigestRunnable, 4000L);
            mainHandler.removeCallbacks(silentEvalRunnable);
            mainHandler.postDelayed(silentEvalRunnable, 8000L);

            isRunning = true;
            Log.i(TAG, "24/7 Dual-Role (Central+Peripheral) Native Mesh active! nodeId=" + myNodeId + " name=" + effectiveName + " leCodedPhy=" + isLeCodedPhySupported() + " bleOnly=" + bleOnlyMode);
            return true;
        } catch (SecurityException se) {
            Log.e(TAG, "startMeshEngine SecurityException: " + se.getMessage());
            mainHandler.postDelayed(() -> startMeshEngine(effectiveName), 5000);
            return false;
        } catch (Exception e) {
            Log.e(TAG, "startMeshEngine exception: " + e.getMessage(), e);
            return false;
        }
    }

    // ── Legacy 31-byte Compliant BLE Advertising ─────────────────────────────
    private byte[] buildManufacturerData(boolean lowPower) {
        if (lowPower) {
            // 12-byte compact distress/beacon payload -> total PDU = 3+4+4+12 = 23 bytes <= 31
            int seq = (int) ((System.currentTimeMillis() / 3000) & 0xFFFF);
            return new byte[]{ 'N', 'E', 'E', 'R', 0x01, (byte) ((seq >> 8) & 0xFF), (byte) (seq & 0xFF), 0, 0, 0, 0, 0 };
        }
        String myNodeId = getOrCreateLocalNodeId(appContext);
        byte[] idBytes = myNodeId.getBytes(StandardCharsets.UTF_8);
        // Primary PDU allows strictly <= 20 bytes mfrData: 'N','E','E','R' (4) + up to 16 bytes nodeId
        if (idBytes.length <= 16) {
            byte[] mfr = new byte[4 + idBytes.length];
            mfr[0] = 'N'; mfr[1] = 'E'; mfr[2] = 'E'; mfr[3] = 'R';
            System.arraycopy(idBytes, 0, mfr, 4, idBytes.length);
            return mfr;
        }
        // Fallback if custom nodeId > 16 bytes: advertise signature only; full ID exchanged on HELLO
        return new byte[]{ 'N', 'E', 'E', 'R' };
    }

    private void startAdvertising(String name) {
        if (bluetoothAdapter == null) return;
        advertiser = bluetoothAdapter.getBluetoothLeAdvertiser();
        if (advertiser == null) {
            Log.w(TAG, "BLE advertising not supported on this hardware");
            return;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                    appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_ADVERTISE)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                Log.w(TAG, "BLUETOOTH_ADVERTISE pending");
                return;
            }
            stopAllAdvertising();

            AdvertiseSettings settings = new AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
                .setConnectable(true)
                .setTimeout(0)
                .build();

            byte[] mfrData = buildManufacturerData(false);
            int pduBytes = computePrimaryAdvBytes(mfrData);
            if (pduBytes > 31) {
                mfrData = new byte[]{ 'N', 'E', 'E', 'R' };
                pduBytes = computePrimaryAdvBytes(mfrData);
            }

            // Primary PDU: Flags (3) + 16-bit UUID (4) + Mfr hdr (4) + 'NEER'+nodeId (<=18) = <=29 bytes!
            AdvertiseData primaryData = new AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .setIncludeTxPowerLevel(false)
                .addServiceUuid(new ParcelUuid(NEERNETRA_16BIT_UUID))
                .addManufacturerData(0x4E65, mfrData)
                .build();

            // Scan Response: ONLY full 128-bit Service UUID = 18 bytes <= 31 bytes!
            AdvertiseData scanResponse = new AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .setIncludeTxPowerLevel(false)
                .addServiceUuid(new ParcelUuid(NEERNETRA_SERVICE_UUID))
                .build();

            advertiser.startAdvertising(settings, primaryData, scanResponse, advertiseCallback);
            Log.i(TAG, "BLE advertising requested (primary=" + pduBytes + "B, scanResp=18B)");
        } catch (SecurityException se) {
            Log.w(TAG, "Advertising SecurityException: " + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Advertising start error: " + e.getMessage());
        }
    }

    private void stopAllAdvertising() {
        if (advertiser == null) return;
        try { advertiser.stopAdvertising(advertiseCallback); } catch (Exception ignored) {}
        if (activeFallbackCallback != null) {
            try { advertiser.stopAdvertising(activeFallbackCallback); } catch (Exception ignored) {}
            activeFallbackCallback = null;
        }
    }

    public synchronized void refreshAdvertising() {
        if (!isRunning || bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) return;
        String myNodeId = getOrCreateLocalNodeId(appContext);
        startAdvertising(getLocalNodeName(appContext, myNodeId));
    }

    private final AdvertiseCallback advertiseCallback = new AdvertiseCallback() {
        @Override
        public void onStartSuccess(AdvertiseSettings settingsInEffect) {
            Log.i(TAG, "BLE Advertising active 24/7 (mode=" + settingsInEffect.getMode() + ", tx=" + settingsInEffect.getTxPowerLevel() + ")");
        }

        @Override
        public void onStartFailure(int errorCode) {
            Log.w(TAG, "BLE Advertising failed code=" + errorCode);
            if (errorCode == ADVERTISE_FAILED_ALREADY_STARTED || advertiser == null) return;
            try {
                if (activeFallbackCallback != null) {
                    try { advertiser.stopAdvertising(activeFallbackCallback); } catch (Exception ignored) {}
                }
                AdvertiseSettings fbSettings = new AdvertiseSettings.Builder()
                    .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_BALANCED)
                    .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                    .setConnectable(true)
                    .setTimeout(0)
                    .build();
                AdvertiseData fbPrimary = new AdvertiseData.Builder()
                    .setIncludeDeviceName(false)
                    .setIncludeTxPowerLevel(false)
                    .addServiceUuid(new ParcelUuid(NEERNETRA_16BIT_UUID))
                    .addManufacturerData(0x4E65, new byte[]{ 'N', 'E', 'E', 'R' })
                    .build();
                activeFallbackCallback = new AdvertiseCallback() {
                    @Override
                    public void onStartSuccess(AdvertiseSettings s) {
                        Log.i(TAG, "BLE Advertising active via compact 15B fallback");
                    }
                    @Override
                    public void onStartFailure(int err) {
                        Log.w(TAG, "BLE Fallback advertising failed code=" + err);
                    }
                };
                advertiser.startAdvertising(fbSettings, fbPrimary, activeFallbackCallback);
            } catch (Exception e) {
                Log.w(TAG, "Fallback advertising error: " + e.getMessage());
            }
        }
    };

    public synchronized void setLowPowerBeaconMode(boolean enable) {
        if (advertiser == null || bluetoothAdapter == null) return;
        try {
            stopAllAdvertising();
            AdvertiseSettings settings = new AdvertiseSettings.Builder()
                .setAdvertiseMode(enable ? AdvertiseSettings.ADVERTISE_MODE_LOW_POWER : AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(enable ? AdvertiseSettings.ADVERTISE_TX_POWER_ULTRA_LOW : AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
                .setConnectable(true)
                .setTimeout(0)
                .build();

            byte[] mfrData = buildManufacturerData(enable);
            AdvertiseData primary = new AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .setIncludeTxPowerLevel(false)
                .addServiceUuid(new ParcelUuid(NEERNETRA_16BIT_UUID))
                .addManufacturerData(0x4E65, mfrData)
                .build();

            AdvertiseData scanResp = new AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .setIncludeTxPowerLevel(false)
                .addServiceUuid(new ParcelUuid(NEERNETRA_SERVICE_UUID))
                .build();

            advertiser.startAdvertising(settings, primary, scanResp, advertiseCallback);
            Log.i(TAG, "Switched BLE adv mode lowPower=" + enable + " (primary=" + computePrimaryAdvBytes(mfrData) + "B)");
        } catch (Exception e) {
            Log.w(TAG, "Error switching beacon mode: " + e.getMessage());
        }
    }

    // ── Native 24/7 Background Scanner + Central Auto-Connect ────────────────
    private void startNativeScanning() {
        if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) return;
        nativeScanner = bluetoothAdapter.getBluetoothLeScanner();
        if (nativeScanner == null) return;

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                    appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_SCAN)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                return;
            }
            if (isScanningNative && nativeScanCallback != null) {
                try { nativeScanner.stopScan(nativeScanCallback); } catch (Exception ignored) {}
                isScanningNative = false;
            }

            List<ScanFilter> filters = new ArrayList<>();
            filters.add(new ScanFilter.Builder().setServiceUuid(new ParcelUuid(NEERNETRA_SERVICE_UUID)).build());
            filters.add(new ScanFilter.Builder().setServiceUuid(new ParcelUuid(NEERNETRA_16BIT_UUID)).build());
            filters.add(new ScanFilter.Builder().setManufacturerData(0x4E65, new byte[]{ 'N', 'E' }).build());

            ScanSettings scanSettings = new ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .setMatchMode(ScanSettings.MATCH_MODE_AGGRESSIVE)
                .setNumOfMatches(ScanSettings.MATCH_NUM_MAX_ADVERTISEMENT)
                .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
                .setReportDelay(0)
                .build();

            nativeScanCallback = new ScanCallback() {
                @Override
                public void onScanResult(int callbackType, ScanResult result) {
                    handleScanResult(result);
                }
                @Override
                public void onBatchScanResults(List<ScanResult> results) {
                    for (ScanResult r : results) handleScanResult(r);
                }
                @Override
                public void onScanFailed(int errorCode) {
                    Log.w(TAG, "Native BLE scan failed code=" + errorCode);
                    isScanningNative = false;
                    mainHandler.postDelayed(() -> {
                        if (isRunning) startNativeScanning();
                    }, 10_000L);
                }
            };

            nativeScanner.startScan(filters, scanSettings, nativeScanCallback);
            isScanningNative = true;
            Log.i(TAG, "Native BLE dual-role scanner started");
        } catch (SecurityException se) {
            Log.w(TAG, "Native scan SecurityException: " + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "Native scan start error: " + e.getMessage());
        }
    }

    private void handleScanResult(ScanResult result) {
        if (result == null || result.getDevice() == null) return;
        BluetoothDevice device = result.getDevice();
        String address = device.getAddress();
        if (address == null || address.isEmpty()) return;
        int rssi = result.getRssi();
        String deviceName = "";
        try {
            deviceName = device.getName();
            if (deviceName == null) deviceName = "";
        } catch (SecurityException ignored) {}

        ScanRecord record = result.getScanRecord();
        boolean isNeer = false;
        String discoveredNodeId = null;

        String devLower = deviceName.toLowerCase(Locale.US);
        if (devLower.contains("neer") || devLower.contains("citizen")) isNeer = true;

        if (record != null) {
            List<ParcelUuid> uuids = record.getServiceUuids();
            if (uuids != null) {
                for (ParcelUuid u : uuids) {
                    if (u != null && (NEERNETRA_SERVICE_UUID.equals(u.getUuid()) || NEERNETRA_16BIT_UUID.equals(u.getUuid()))) {
                        isNeer = true;
                        break;
                    }
                }
            }
            byte[] mfr = record.getManufacturerSpecificData(0x4E65);
            if (mfr != null && mfr.length >= 2 && mfr[0] == 'N' && mfr[1] == 'E') {
                isNeer = true;
                discoveredNodeId = extractNodeIdFromMfr(mfr);
            }
        }
        if (!isNeer) return;

        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (discoveredNodeId != null && discoveredNodeId.equalsIgnoreCase(myNodeId)) {
            return;
        }
        if (discoveredNodeId != null && isTestOrSimulatedPeer(discoveredNodeId, deviceName)) {
            return;
        }

        long now = System.currentTimeMillis();
        Long lastLog = nativePeerLastSeen.get(address);
        nativePeerLastSeen.put(address, now);
        peerRssiByMac.put(address, rssi);

        if (discoveredNodeId != null && !isRawMacAddress(discoveredNodeId)) {
            macToNodeId.put(address, discoveredNodeId);
            nodeIdToMac.put(discoveredNodeId, address);
            pendingMacPeers.remove(address);

            MeshRoute directRoute = routingTable.get(discoveredNodeId);
            if (directRoute == null) directRoute = new MeshRoute();
            directRoute.peerId = discoveredNodeId;
            if (!deviceName.isEmpty() && !isDefaultGenericName(deviceName)) {
                directRoute.name = deviceName;
            } else if (directRoute.name == null || directRoute.name.isEmpty()) {
                directRoute.name = "Citizen [" + idSuffix(discoveredNodeId) + "]";
            }
            directRoute.hopCount = 1;
            directRoute.nextHop = address;
            directRoute.lastSeen = now;
            if (directRoute.status == null || "IDLE".equals(directRoute.status)) directRoute.status = "SAFE";
            routingTable.put(discoveredNodeId, directRoute);
            persistRoutingTable();

            emitPeerFound(discoveredNodeId, directRoute.name, rssi, 1, 45, address, "ble");
        } else {
            // MAC-only peer (older APK or compact beacon): connect immediately to complete HELLO handshake!
            String knownId = macToNodeId.get(address);
            if (knownId != null && !isRawMacAddress(knownId)) {
                MeshRoute r = routingTable.get(knownId);
                if (r != null) {
                    r.lastSeen = now;
                    r.hopCount = 1;
                    r.nextHop = address;
                    emitPeerFound(knownId, r.name, rssi, 1, 45, address, "ble");
                }
            } else {
                pendingMacPeers.add(address);
            }
        }

        if (lastLog == null || now - lastLog > 30_000L) {
            Log.i(TAG, "Scan found NeerNetra peer id=" + (discoveredNodeId != null ? discoveredNodeId : "MAC-pending") + " mac=" + address + " rssi=" + rssi);
        }

        // Dual-role Central auto-connect with tie-breaking + reverse fallback
        maybeConnectAsCentral(device, discoveredNodeId);
    }

    private static String extractNodeIdFromMfr(byte[] mfr) {
        if (mfr == null || mfr.length <= 4 || mfr[2] != 'E' || mfr[3] != 'R') return null;
        int end = mfr.length;
        // Skip low-power beacon flag byte 0x01
        if (end > 4 && mfr[4] == 0x01) return null;
        // Strip legacy 2 trailing sequence bytes if either byte is non-ID ASCII
        if (end >= 10) {
            boolean tailValid = isIdByte(mfr[end - 1]) && isIdByte(mfr[end - 2]);
            if (!tailValid) {
                end -= 2;
            }
        }
        String candidate = new String(mfr, 4, Math.max(0, end - 4), StandardCharsets.UTF_8)
            .trim().replaceAll("[^a-zA-Z0-9_-]", "");
        if (candidate.startsWith("dev_") && candidate.length() >= 8) {
            return candidate;
        }
        return null;
    }

    private static boolean isIdByte(byte b) {
        int c = b & 0xFF;
        return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '-';
    }

    private void maybeConnectAsCentral(BluetoothDevice device, String discoveredNodeId) {
        String addr = device.getAddress();
        if (addr == null || connectedPeripherals.containsKey(addr)) return;
        if (isCentralConnectedByAddress(addr)) return;
        if (connectedPeripherals.size() >= MAX_CENTRAL_LINKS) return;

        long now = System.currentTimeMillis();
        Long backoffUntil = peripheralConnectBackoff.get(addr);
        if (backoffUntil != null && now < backoffUntil) return;

        String myNodeId = getOrCreateLocalNodeId(appContext);
        boolean shouldDialNow = (discoveredNodeId == null) || (myNodeId.compareToIgnoreCase(discoveredNodeId) < 0);

        if (shouldDialNow) {
            cancelPendingReverseConnect(addr);
            initiateCentralConnection(device);
        } else if (!pendingReverseConnects.containsKey(addr)) {
            // Tie-breaker fallback: if the peer didn't dial us within 4s, dial it anyway!
            Runnable r = () -> {
                pendingReverseConnects.remove(addr);
                if (isRunning && !connectedPeripherals.containsKey(addr) && !isCentralConnectedByAddress(addr)) {
                    if (connectedPeripherals.size() < MAX_CENTRAL_LINKS) {
                        Log.i(TAG, "Reverse tie-break dial to peripheral " + addr);
                        initiateCentralConnection(device);
                    }
                }
            };
            pendingReverseConnects.put(addr, r);
            mainHandler.postDelayed(r, 4000L);
        }
    }

    private boolean isCentralConnectedByAddress(String addr) {
        synchronized (connectedCentrals) {
            for (BluetoothDevice d : connectedCentrals) {
                if (addr.equalsIgnoreCase(d.getAddress())) return true;
            }
        }
        return false;
    }

    private void cancelPendingReverseConnect(String addr) {
        Runnable r = pendingReverseConnects.remove(addr);
        if (r != null) mainHandler.removeCallbacks(r);
    }

    private void initiateCentralConnection(BluetoothDevice device) {
        String addr = device.getAddress();
        mainHandler.post(() -> {
            try {
                if (!isRunning || connectedPeripherals.containsKey(addr)) return;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                        appContext.checkSelfPermission(android.Manifest.permission.BLUETOOTH_CONNECT)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    return;
                }
                Log.i(TAG, "Native Central dialing peripheral: " + addr);
                BluetoothGatt gatt;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    gatt = device.connectGatt(appContext, false, clientGattCallback, BluetoothDevice.TRANSPORT_LE);
                } else {
                    gatt = device.connectGatt(appContext, false, clientGattCallback);
                }
                if (gatt != null) {
                    connectedPeripherals.put(addr, gatt);
                    peripheralMtus.put(addr, 23);
                    peripheralReady.put(addr, false);
                }
            } catch (SecurityException se) {
                Log.w(TAG, "connectGatt SecurityException: " + se.getMessage());
            } catch (Exception e) {
                Log.w(TAG, "connectGatt error for " + addr + ": " + e.getMessage());
                scheduleConnectBackoff(addr);
            }
        });
    }

    private void scheduleConnectBackoff(String addr) {
        int fails = peripheralFailCounts.getOrDefault(addr, 0) + 1;
        peripheralFailCounts.put(addr, Math.min(fails, 6));
        long delayMs = Math.min(30_000L, (1L << Math.min(fails, 5)) * 1000L);
        peripheralConnectBackoff.put(addr, System.currentTimeMillis() + delayMs);
    }

    private final BluetoothGattCallback clientGattCallback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
            String addr = gatt.getDevice().getAddress();
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                Log.i(TAG, "Native Central connected to peripheral " + addr);
                peripheralFailCounts.remove(addr);
                peripheralConnectBackoff.remove(addr);
                cancelPendingReverseConnect(addr);
                connectedPeripherals.put(addr, gatt);
                peripheralMtus.put(addr, 23);
                peripheralReady.put(addr, false);

                // Request MTU 512 first; defer optional LE Coded PHY upgrade until AFTER services & CCCD settle
                // (calling setPreferredPhy immediately on STATE_CONNECTED stalls/disconnects some Android 14-16 OEM stacks!)
                Runnable fallbackDiscover = () -> {
                    pendingMtuFallbacks.remove(addr);
                    try {
                        if (connectedPeripherals.get(addr) == gatt) {
                            gatt.discoverServices();
                        }
                    } catch (Exception ignored) {}
                };
                pendingMtuFallbacks.put(addr, fallbackDiscover);
                mainHandler.postDelayed(fallbackDiscover, 1500L);
                try {
                    boolean requested = gatt.requestMtu(512);
                    if (!requested) {
                        mainHandler.removeCallbacks(fallbackDiscover);
                        pendingMtuFallbacks.remove(addr);
                        mainHandler.postDelayed(() -> {
                            try {
                                if (connectedPeripherals.get(addr) == gatt) gatt.discoverServices();
                            } catch (Exception ignored) {}
                        }, 200L);
                    }
                } catch (Exception e) {
                    mainHandler.removeCallbacks(fallbackDiscover);
                    pendingMtuFallbacks.remove(addr);
                    mainHandler.postDelayed(() -> {
                        try {
                            if (connectedPeripherals.get(addr) == gatt) gatt.discoverServices();
                        } catch (Exception ignored) {}
                    }, 200L);
                }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED || status != BluetoothGatt.GATT_SUCCESS) {
                lastConnectError = "addr=" + addr + " status=" + status + " state=" + newState;
                Log.i(TAG, "Native Central disconnected " + addr + " (status=" + status + ", state=" + newState + ")");
                cleanupPeripheralLink(addr, gatt);
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    scheduleConnectBackoff(addr);
                }
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
            String addr = gatt.getDevice().getAddress();
            Runnable fb = pendingMtuFallbacks.remove(addr);
            if (fb != null) mainHandler.removeCallbacks(fb);
            int actualMtu = (status == BluetoothGatt.GATT_SUCCESS && mtu >= 23) ? mtu : 23;
            peripheralMtus.put(addr, actualMtu);
            Log.i(TAG, "Peripheral " + addr + " actual negotiated MTU=" + actualMtu + " (status=" + status + ")");
            // Short 200ms settle delay improves discoverServices reliability on Android 14-16 chipsets
            mainHandler.postDelayed(() -> {
                try {
                    if (connectedPeripherals.get(addr) == gatt) gatt.discoverServices();
                } catch (Exception ignored) {}
            }, 200L);
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt gatt, int status) {
            String addr = gatt.getDevice().getAddress();
            if (status != BluetoothGatt.GATT_SUCCESS) {
                lastConnectError = "discoverServices status=" + status + " addr=" + addr;
                Log.w(TAG, "discoverServices failed for " + addr + " status=" + status);
                return;
            }
            BluetoothGattService svc = gatt.getService(NEERNETRA_SERVICE_UUID);
            if (svc == null) {
                lastConnectError = "serviceMissing addr=" + addr;
                Log.w(TAG, "NeerNetra service missing on " + addr);
                cleanupPeripheralLink(addr, gatt);
                scheduleConnectBackoff(addr);
                return;
            }
            BluetoothGattCharacteristic writeChar = svc.getCharacteristic(WRITE_CHAR_UUID);
            BluetoothGattCharacteristic notifyChar = svc.getCharacteristic(NOTIFY_CHAR_UUID);
            if (writeChar == null) {
                lastConnectError = "writeCharMissing addr=" + addr;
                cleanupPeripheralLink(addr, gatt);
                return;
            }
            peripheralWriteChars.put(addr, writeChar);

            if (notifyChar != null) {
                try {
                    gatt.setCharacteristicNotification(notifyChar, true);
                    BluetoothGattDescriptor cccd = notifyChar.getDescriptor(CLIENT_CONFIG_UUID);
                    if (cccd != null) {
                        // Safety timer: if OEM Android 16 swallows onDescriptorWrite, STILL mark peripheral ready so TX works!
                        Runnable oldCccdFb = pendingCccdFallbacks.remove(addr);
                        if (oldCccdFb != null) mainHandler.removeCallbacks(oldCccdFb);
                        Runnable cccdFallback = () -> {
                            pendingCccdFallbacks.remove(addr);
                            if (connectedPeripherals.get(addr) == gatt && !Boolean.TRUE.equals(peripheralReady.get(addr))) {
                                Log.w(TAG, "CCCD callback timeout on " + addr + " — marking peripheral ready for TX anyway!");
                                markPeripheralReadyAndGreet(addr);
                            }
                        };
                        pendingCccdFallbacks.put(addr, cccdFallback);
                        mainHandler.postDelayed(cccdFallback, 1500L);

                        boolean writeQueued;
                        if (Build.VERSION.SDK_INT >= 33) {
                            writeQueued = gatt.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == BluetoothStatusCodes.SUCCESS;
                        } else {
                            cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                            writeQueued = gatt.writeDescriptor(cccd);
                        }
                        if (writeQueued) {
                            return;
                        }
                        // If writeDescriptor failed synchronously, cancel timer & mark ready immediately!
                        mainHandler.removeCallbacks(cccdFallback);
                        pendingCccdFallbacks.remove(addr);
                        Log.w(TAG, "writeDescriptor returned non-success on " + addr + " — falling back to immediate TX ready");
                    }
                } catch (Exception e) {
                    Log.w(TAG, "CCCD subscribe error for " + addr + ": " + e.getMessage());
                }
            }
            // Fallback if no CCCD descriptor present or writeDescriptor failed
            markPeripheralReadyAndGreet(addr);
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt gatt, BluetoothGattDescriptor descriptor, int status) {
            String addr = gatt.getDevice().getAddress();
            Runnable cccdFb = pendingCccdFallbacks.remove(addr);
            if (cccdFb != null) mainHandler.removeCallbacks(cccdFb);
            Log.i(TAG, "Subscribed to notifications on " + addr + " status=" + status);
            markPeripheralReadyAndGreet(addr);
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
            String addr = gatt.getDevice().getAddress();
            peripheralWriteTimeoutCounts.remove(addr);
            Runnable wd = peripheralWriteWatchdogs.remove(addr);
            if (wd != null) mainHandler.removeCallbacks(wd);
            synchronized (peripheralWriting) {
                peripheralWriting.put(addr, false);
            }
            processNextPeripheralWrite(addr);
        }

        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic) {
            if (Build.VERSION.SDK_INT >= 33) return; // handled by 3-arg overload on API 33+
            byte[] val = characteristic.getValue();
            if (val != null && val.length > 0) {
                handleIncomingRawOrSlicedWrite(gatt.getDevice().getAddress(), val);
            }
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, byte[] value) {
            if (value != null && value.length > 0) {
                handleIncomingRawOrSlicedWrite(gatt.getDevice().getAddress(), value);
            }
        }
    };

    private void markPeripheralReadyAndGreet(String addr) {
        peripheralReady.put(addr, true);
        emitEventToReactNative("onPeripheralConnected", addr);
        // Send immediate HELLO + gossip table directly to this newly connected peripheral
        byte[] helloBytes = buildGossipBeaconBytes();
        if (helloBytes != null) {
            enqueuePeripheralWrite(addr, helloBytes);
        }
        // Flush any queued 15-min Store-and-Forward packets & emergency DTN digest over this new BLE link
        mainHandler.postDelayed(() -> {
            if (!Boolean.TRUE.equals(peripheralReady.get(addr))) return;
            flushOutboxToBleMac(addr, true);
            if (dtnState == DtnState.ACTIVE_EMERGENCY_CACHE || hasDirtyDtnEntries()) {
                byte[] digest = buildCacheDigestBytes();
                if (digest != null) enqueuePeripheralWrite(addr, digest);
            }
        }, 350L);
        processNextPeripheralWrite(addr);
    }

    private void cleanupPeripheralLink(String addr, BluetoothGatt gatt) {
        Runnable fb = pendingMtuFallbacks.remove(addr);
        if (fb != null) mainHandler.removeCallbacks(fb);
        Runnable cccdFb = pendingCccdFallbacks.remove(addr);
        if (cccdFb != null) mainHandler.removeCallbacks(cccdFb);
        Runnable wd = peripheralWriteWatchdogs.remove(addr);
        if (wd != null) mainHandler.removeCallbacks(wd);
        peripheralWriteTimeoutCounts.remove(addr);
        peripheralWriteQueues.remove(addr);
        peripheralWriting.remove(addr);
        peripheralWriteChars.remove(addr);
        peripheralMtus.remove(addr);
        peripheralReady.remove(addr);
        connectedPeripherals.remove(addr);
        if (gatt != null) {
            try { gatt.disconnect(); } catch (Exception ignored) {}
            try { gatt.close(); } catch (Exception ignored) {}
        }
        emitEventToReactNative("onPeripheralDisconnected", addr);
    }

    private void cleanupBleConnections() {
        for (Map.Entry<String, BluetoothGatt> entry : new ArrayList<>(connectedPeripherals.entrySet())) {
            cleanupPeripheralLink(entry.getKey(), entry.getValue());
        }
        synchronized (connectedCentrals) {
            connectedCentrals.clear();
        }
        deviceMtus.clear();
        notificationQueues.clear();
        isNotifying.clear();
        for (Runnable wd : notificationWatchdogs.values()) {
            mainHandler.removeCallbacks(wd);
        }
        notificationWatchdogs.clear();
        notificationTimeoutCounts.clear();
    }

    // ── Serialized Peripheral Write Queue (supports 0x53 & 0x54 slicing) ─────
    private void enqueuePeripheralWrite(String addr, byte[] data) {
        if (data == null || data.length == 0) return;
        if (!Boolean.TRUE.equals(peripheralReady.get(addr))) return;
        int mtu = peripheralMtus.getOrDefault(addr, 23);
        int maxAttrLen = Math.max(20, Math.min(509, mtu - 3));
        Queue<byte[]> queue = peripheralWriteQueues.computeIfAbsent(addr, k -> new ConcurrentLinkedQueue<>());
        enqueueSlicedFrames(queue, data, maxAttrLen);
        processNextPeripheralWrite(addr);
    }

    private void processNextPeripheralWrite(String addr) {
        synchronized (peripheralWriting) {
            if (Boolean.TRUE.equals(peripheralWriting.get(addr))) return;
            Queue<byte[]> queue = peripheralWriteQueues.get(addr);
            if (queue == null || queue.isEmpty()) return;
            BluetoothGatt gatt = connectedPeripherals.get(addr);
            BluetoothGattCharacteristic writeChar = peripheralWriteChars.get(addr);
            if (gatt == null || writeChar == null) {
                queue.clear();
                return;
            }
            byte[] chunk = queue.poll();
            if (chunk == null) return;

            peripheralWriting.put(addr, true);
            boolean sent = false;
            int props = writeChar.getProperties();
            boolean preferNoResp = (props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0;
            int writeType = preferNoResp
                ? BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
                : BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT;
            try {
                if (Build.VERSION.SDK_INT >= 33) {
                    int rc = gatt.writeCharacteristic(writeChar, chunk, writeType);
                    sent = (rc == BluetoothStatusCodes.SUCCESS);
                    // Fallback to alternate write type if OEM rejects primary mode
                    if (!sent) {
                        int altType = preferNoResp
                            ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                            : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
                        rc = gatt.writeCharacteristic(writeChar, chunk, altType);
                        sent = (rc == BluetoothStatusCodes.SUCCESS);
                    }
                } else {
                    writeChar.setWriteType(writeType);
                    writeChar.setValue(chunk);
                    sent = gatt.writeCharacteristic(writeChar);
                    if (!sent) {
                        int altType = preferNoResp
                            ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                            : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE;
                        writeChar.setWriteType(altType);
                        writeChar.setValue(chunk);
                        sent = gatt.writeCharacteristic(writeChar);
                    }
                }
                if (sent) {
                    lastTxTimestampMs = System.currentTimeMillis();
                    lastTxStatus = "OK_BLE_" + (preferNoResp ? "NR" : "RESP");
                    peripheralWriteTimeoutCounts.remove(addr);
                } else {
                    int retries = peripheralWriteTimeoutCounts.getOrDefault(addr + ":rc", 0) + 1;
                    lastTxStatus = "RETRY_BLE_" + retries;
                    if (retries <= 3) {
                        peripheralWriteTimeoutCounts.put(addr + ":rc", retries);
                        // Preserve chunk at front of queue (avoid permanent drop on Android 13-16 BUSY!)
                        Queue<byte[]> requeue = new ConcurrentLinkedQueue<>();
                        requeue.add(chunk);
                        requeue.addAll(queue);
                        queue.clear();
                        queue.addAll(requeue);
                    } else {
                        peripheralWriteTimeoutCounts.remove(addr + ":rc");
                        lastTxStatus = "FAIL_BLE_WRITE";
                    }
                }
            } catch (Exception e) {
                lastTxStatus = "ERR:" + e.getMessage();
                Log.w(TAG, "writeCharacteristic error to " + addr + ": " + e.getMessage());
            }

            if (!sent) {
                peripheralWriting.put(addr, false);
                mainHandler.postDelayed(() -> processNextPeripheralWrite(addr), 60);
                return;
            }

            Runnable oldWd = peripheralWriteWatchdogs.remove(addr);
            if (oldWd != null) mainHandler.removeCallbacks(oldWd);
            Runnable wd = () -> {
                synchronized (peripheralWriting) {
                    if (Boolean.TRUE.equals(peripheralWriting.get(addr))) {
                        int count = peripheralWriteTimeoutCounts.getOrDefault(addr, 0) + 1;
                        peripheralWriteTimeoutCounts.put(addr, count);
                        if (count >= WATCHDOG_MAX_TIMEOUTS) {
                            Log.w(TAG, "Evicting unresponsive peripheral " + addr);
                            cleanupPeripheralLink(addr, connectedPeripherals.get(addr));
                        } else {
                            peripheralWriting.put(addr, false);
                            processNextPeripheralWrite(addr);
                        }
                    }
                }
            };
            peripheralWriteWatchdogs.put(addr, wd);
            mainHandler.postDelayed(wd, WATCHDOG_TIMEOUT_MS);
        }
    }

    // ── Serialized Central Notification Queue (supports 0x53 & 0x54 slicing) ─
    private void enqueueSlicedFrames(Queue<byte[]> queue, byte[] data, int maxAttrLen) {
        if (data.length <= maxAttrLen) {
            queue.add(data);
            return;
        }
        int pktId = rollingPacketId.incrementAndGet() & 0xFF;
        int stdPayloadSize = Math.max(16, maxAttrLen - 4);
        int stdSlices = (int) Math.ceil((double) data.length / stdPayloadSize);
        if (stdSlices <= 255) {
            for (int i = 0; i < stdSlices; i++) {
                int start = i * stdPayloadSize;
                int len = Math.min(start + stdPayloadSize, data.length) - start;
                byte[] chunk = new byte[4 + len];
                chunk[0] = (byte) 0x53;
                chunk[1] = (byte) pktId;
                chunk[2] = (byte) i;
                chunk[3] = (byte) stdSlices;
                System.arraycopy(data, start, chunk, 4, len);
                queue.add(chunk);
            }
        } else {
            // Extended slicing 0x54: [0x54, pktId, seqHi, seqLo, totalHi, totalLo, ...data]
            int extPayloadSize = Math.max(14, maxAttrLen - 6);
            int extSlices = Math.min(65535, (int) Math.ceil((double) data.length / extPayloadSize));
            for (int i = 0; i < extSlices; i++) {
                int start = i * extPayloadSize;
                int len = Math.min(start + extPayloadSize, data.length) - start;
                byte[] chunk = new byte[6 + len];
                chunk[0] = (byte) 0x54;
                chunk[1] = (byte) pktId;
                chunk[2] = (byte) ((i >> 8) & 0xFF);
                chunk[3] = (byte) (i & 0xFF);
                chunk[4] = (byte) ((extSlices >> 8) & 0xFF);
                chunk[5] = (byte) (extSlices & 0xFF);
                System.arraycopy(data, start, chunk, 6, len);
                queue.add(chunk);
            }
        }
    }

    private boolean sendRawNotification(BluetoothDevice device, byte[] data) {
        if (gattServer == null || notifyCharacteristic == null || device == null) return false;
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                return gattServer.notifyCharacteristicChanged(device, notifyCharacteristic, false, data) == BluetoothStatusCodes.SUCCESS;
            } else {
                notifyCharacteristic.setValue(data);
                return gattServer.notifyCharacteristicChanged(device, notifyCharacteristic, false);
            }
        } catch (Throwable t) {
            return false;
        }
    }

    private void enqueueCentralNotification(BluetoothDevice device, byte[] data) {
        if (device == null || data == null || data.length == 0) return;
        String addr = device.getAddress();
        int devMtu = deviceMtus.getOrDefault(addr, 23);
        int maxAttrLen = Math.max(20, Math.min(509, devMtu - 3));
        Queue<byte[]> queue = notificationQueues.computeIfAbsent(addr, k -> new ConcurrentLinkedQueue<>());
        enqueueSlicedFrames(queue, data, maxAttrLen);
        processNextNotification(device);
    }

    private void processNextNotification(BluetoothDevice device) {
        if (device == null) return;
        String addr = device.getAddress();
        synchronized (isNotifying) {
            if (Boolean.TRUE.equals(isNotifying.get(addr))) return;
            Queue<byte[]> queue = notificationQueues.get(addr);
            if (queue == null || queue.isEmpty()) return;
            byte[] chunk = queue.poll();
            if (chunk == null) return;

            isNotifying.put(addr, true);
            boolean sent = sendRawNotification(device, chunk);
            if (!sent) {
                isNotifying.put(addr, false);
                mainHandler.postDelayed(() -> processNextNotification(device), 60);
                return;
            }

            Runnable oldWd = notificationWatchdogs.remove(addr);
            if (oldWd != null) mainHandler.removeCallbacks(oldWd);
            Runnable wd = () -> {
                synchronized (isNotifying) {
                    if (Boolean.TRUE.equals(isNotifying.get(addr))) {
                        int count = notificationTimeoutCounts.getOrDefault(addr, 0) + 1;
                        notificationTimeoutCounts.put(addr, count);
                        if (count >= WATCHDOG_MAX_TIMEOUTS) {
                            Log.w(TAG, "Evicting unresponsive central " + addr + " after " + count + " timeouts");
                            notificationTimeoutCounts.remove(addr);
                            notificationWatchdogs.remove(addr);
                            notificationQueues.remove(addr);
                            isNotifying.remove(addr);
                            deviceMtus.remove(addr);
                            synchronized (connectedCentrals) {
                                connectedCentrals.remove(device);
                            }
                        } else {
                            isNotifying.put(addr, false);
                            processNextNotification(device);
                        }
                    }
                }
            };
            notificationWatchdogs.put(addr, wd);
            mainHandler.postDelayed(wd, WATCHDOG_TIMEOUT_MS);
        }
    }

    // ── Unified Send / Relay Across ALL Transports ───────────────────────────
    public int notifyAllClients(String base64Data) {
        if (base64Data == null || base64Data.trim().isEmpty()) return 0;
        try {
            byte[] data = android.util.Base64.decode(base64Data.trim(), android.util.Base64.NO_WRAP);
            if (data == null || data.length == 0) return 0;
            return sendBytesToAllTransports(data, null, null);
        } catch (Throwable e) {
            Log.e(TAG, "notifyAllClients error: " + e.getMessage());
            return 0;
        }
    }

    public boolean sendRawJsonPacket(String json, String excludeTransport) {
        if (json == null || json.trim().isEmpty()) return false;
        byte[] bytes = json.trim().getBytes(StandardCharsets.UTF_8);
        return sendBytesToAllTransports(bytes, excludeTransport, null) > 0;
    }

    public void relayPacketToAllTransports(String msgId, byte[] packetBytes) {
        if (packetBytes == null || packetBytes.length == 0) return;
        if (msgId != null && !msgId.isEmpty()) {
            seenMessageIds.put(msgId, System.currentTimeMillis());
        }
        // Single unified send (no double Wi-Fi broadcast!)
        sendBytesToAllTransports(packetBytes, null, null);
    }

    private int sendBytesToAllTransports(byte[] data, String excludeTransport, String preferredTargetId) {
        if (data == null || data.length == 0) return 0;

        String msgId = "";
        int pktType = -1;
        String destId = preferredTargetId != null ? preferredTargetId : "";
        // Register msgId in dedup cache so our own packet never loops back
        try {
            String str = new String(data, StandardCharsets.UTF_8).trim();
            if (str.startsWith("{")) {
                JSONObject jo = new JSONObject(str);
                msgId = firstNonEmpty(jo.optString("m", ""), jo.optString("msg_id", ""));
                if (!msgId.isEmpty()) seenMessageIds.put(msgId, System.currentTimeMillis());
                pktType = parsePacketType(jo);
                if (destId.isEmpty()) {
                    destId = firstNonEmpty(jo.optString("d", ""), jo.optString("dest_id", ""), jo.optString("to", ""));
                }
            }
        } catch (Exception ignored) {}

        // 1. High-speed Wi-Fi Mesh (NAN + P2P + UDP 8765) — strictly bypassed in BLE-Only Mode!
        int wifiSent = 0;
        if (!bleOnlyMode) {
            try {
                String excludeIp = (excludeTransport != null && excludeTransport.startsWith("wifi:"))
                        ? excludeTransport.substring(5) : null;
                NeerNetraWifiMeshManager wifi = NeerNetraWifiMeshManager.getInstance(appContext);
                if (wifi.isWifiMeshEnabled()) {
                    wifi.broadcastPacketOverWifi(data, destId.isEmpty() ? null : destId, excludeIp);
                }
            } catch (Exception we) {
                Log.w(TAG, "Wi-Fi broadcast error: " + we.getMessage());
            }
        }

        // 2. Resolve direct or multi-hop nextHop BLE MAC for directed unicast forwarding
        boolean isUnicastTarget = !destId.isEmpty() && !"BROADCAST".equalsIgnoreCase(destId) && !"GROUP_CALL".equalsIgnoreCase(destId);
        boolean eligibleForDirected = isUnicastTarget && (pktType == PKT_CALL_REQ || pktType == PKT_CALL_ACCEPT || pktType == PKT_CHAT);
        String directMac = isUnicastTarget ? resolveDirectBleMac(destId) : null;

        int bleSent = 0;
        if (eligibleForDirected && directMac != null && !directMac.equalsIgnoreCase(excludeTransport)) {
            // Send ONLY to nextHop BLE link first; flood remaining links if no t=6 ACK arrives within 1.2s!
            if (sendBytesToSingleBleMac(directMac, data)) {
                bleSent = 1;
                if (!msgId.isEmpty() && countOtherBleLinks(directMac, excludeTransport) > 0) {
                    scheduleDirectedFloodFallback(msgId, data, directMac, excludeTransport);
                }
                Log.d(TAG, "Directed BLE forward pkt type=" + pktType + " id=" + msgId + " target=" + destId + " -> nextHopMac=" + directMac);
            }
        }

        // If directed send wasn't eligible or directMac wasn't live, flood all BLE links (skipping source link)
        if (bleSent == 0) {
            bleSent = floodBytesToAllBleLinks(data, excludeTransport, null);
        }

        // 3. Store-and-Forward Outbox (15 min / 50 pkts) for undelivered CHAT / CALL_REQ when offline/no links
        if (bleSent == 0 && wifiSent == 0 && (pktType == PKT_CHAT || pktType == PKT_CALL_REQ)) {
            // Also force-kick any connected peripheral whose writeChar exists even if CCCD callback was delayed
            for (Map.Entry<String, BluetoothGattCharacteristic> entry : peripheralWriteChars.entrySet()) {
                String pAddr = entry.getKey();
                if (entry.getValue() != null && connectedPeripherals.containsKey(pAddr) && !Boolean.TRUE.equals(peripheralReady.get(pAddr))) {
                    markPeripheralReadyAndGreet(pAddr);
                    enqueuePeripheralWrite(pAddr, data);
                    bleSent++;
                }
            }
            if (bleSent == 0) {
                enqueueOutbox(msgId, destId, pktType, data);
            }
        }
        if (bleSent > 0) {
            lastTxTimestampMs = System.currentTimeMillis();
        }

        return bleSent + wifiSent;
    }

    /** Send PKT_CALL_ACCEPT / PKT_CALL_DECLINE / PKT_CALL_END natively in 0ms (even if JS is asleep). */
    public void sendCallSignalNative(String targetId, int pktType, String callId) {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            String myNodeName = getLocalNodeName(appContext, myNodeId);
            String dest = (targetId != null && !targetId.trim().isEmpty()) ? targetId.trim() : "GROUP_CALL";
            JSONObject p = new JSONObject();
            p.put("responderId", myNodeId);
            p.put("responderName", myNodeName);
            p.put("targetId", dest);
            p.put("targetNodeId", dest);
            if (callId != null && !callId.isEmpty()) p.put("callId", callId);
            p.put("status", pktType == PKT_CALL_ACCEPT ? "ACCEPTED" : (pktType == PKT_CALL_DECLINE ? "DECLINED" : "ENDED"));
            p.put("timestamp", System.currentTimeMillis());

            JSONObject env = new JSONObject();
            env.put("t", pktType);
            env.put("type", pktType == PKT_CALL_ACCEPT ? "CALL_ACCEPT" : (pktType == PKT_CALL_DECLINE ? "CALL_DECLINE" : "CALL_END"));
            env.put("m", "csig_" + System.currentTimeMillis() + "_" + idSuffix(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", myNodeName);
            env.put("d", dest);
            if (callId != null && !callId.isEmpty()) env.put("call_id", callId);
            env.put("ttl", CALL_TTL);
            env.put("p", p.toString());

            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, dest);
            Log.i(TAG, "Native call signal sent: type=" + pktType + " dest=" + dest);
        } catch (Exception e) {
            Log.w(TAG, "sendCallSignalNative error: " + e.getMessage());
        }
    }

    private String resolveDirectBleMac(String targetId) {
        if (targetId == null || targetId.isEmpty()) return null;
        String mac = nodeIdToMac.get(targetId);
        if (mac != null && isBleMacConnectedAndReady(mac)) return mac;

        MeshRoute route = routingTable.get(targetId);
        if (route != null && route.nextHop != null && !route.nextHop.isEmpty()) {
            if (isBleMacConnectedAndReady(route.nextHop)) return route.nextHop;
            String hopMac = nodeIdToMac.get(route.nextHop);
            if (hopMac != null && isBleMacConnectedAndReady(hopMac)) return hopMac;
        }
        return null;
    }

    private boolean isBleMacConnectedAndReady(String mac) {
        if (mac == null || mac.isEmpty()) return false;
        if (connectedPeripherals.containsKey(mac) && Boolean.TRUE.equals(peripheralReady.get(mac))) return true;
        synchronized (connectedCentrals) {
            for (BluetoothDevice d : connectedCentrals) {
                if (mac.equalsIgnoreCase(d.getAddress())) return true;
            }
        }
        return false;
    }

    private boolean sendBytesToSingleBleMac(String mac, byte[] data) {
        if (mac == null || data == null || data.length == 0) return false;
        if (connectedPeripherals.containsKey(mac) && Boolean.TRUE.equals(peripheralReady.get(mac))) {
            enqueuePeripheralWrite(mac, data);
            return true;
        }
        if (notifyCharacteristic != null && gattServer != null) {
            BluetoothDevice matched = null;
            synchronized (connectedCentrals) {
                for (BluetoothDevice d : connectedCentrals) {
                    if (mac.equalsIgnoreCase(d.getAddress())) {
                        matched = d;
                        break;
                    }
                }
            }
            if (matched != null) {
                enqueueCentralNotification(matched, data);
                return true;
            }
        }
        return false;
    }

    private int countOtherBleLinks(String excludeMac1, String excludeMac2) {
        int count = 0;
        synchronized (connectedCentrals) {
            for (BluetoothDevice d : connectedCentrals) {
                String a = d.getAddress();
                if (excludeMac1 != null && excludeMac1.equalsIgnoreCase(a)) continue;
                if (excludeMac2 != null && excludeMac2.equalsIgnoreCase(a)) continue;
                count++;
            }
        }
        for (String a : connectedPeripherals.keySet()) {
            if (!Boolean.TRUE.equals(peripheralReady.get(a))) continue;
            if (excludeMac1 != null && excludeMac1.equalsIgnoreCase(a)) continue;
            if (excludeMac2 != null && excludeMac2.equalsIgnoreCase(a)) continue;
            count++;
        }
        return count;
    }

    private int floodBytesToAllBleLinks(byte[] data, String excludeTransport1, String excludeTransport2) {
        int bleSent = 0;
        if (notifyCharacteristic != null && gattServer != null) {
            List<BluetoothDevice> snapshot;
            synchronized (connectedCentrals) {
                snapshot = new ArrayList<>(connectedCentrals);
            }
            for (BluetoothDevice device : snapshot) {
                String addr = device.getAddress();
                if (excludeTransport1 != null && excludeTransport1.equalsIgnoreCase(addr)) continue;
                if (excludeTransport2 != null && excludeTransport2.equalsIgnoreCase(addr)) continue;
                enqueueCentralNotification(device, data);
                bleSent++;
            }
        }
        for (String addr : new ArrayList<>(connectedPeripherals.keySet())) {
            if (excludeTransport1 != null && excludeTransport1.equalsIgnoreCase(addr)) continue;
            if (excludeTransport2 != null && excludeTransport2.equalsIgnoreCase(addr)) continue;
            if (!Boolean.TRUE.equals(peripheralReady.get(addr))) continue;
            enqueuePeripheralWrite(addr, data);
            bleSent++;
        }
        return bleSent;
    }

    private void scheduleDirectedFloodFallback(String msgId, byte[] data, String triedMac, String sourceExclude) {
        Runnable old = pendingAckFallbacks.remove(msgId);
        if (old != null) mainHandler.removeCallbacks(old);
        Runnable fallback = () -> {
            pendingAckFallbacks.remove(msgId);
            int flooded = floodBytesToAllBleLinks(data, sourceExclude, triedMac);
            if (flooded > 0) {
                Log.i(TAG, "Directed nextHop ACK timeout (1.2s) for " + msgId + " — flood fallback across " + flooded + " other BLE links");
            }
        };
        pendingAckFallbacks.put(msgId, fallback);
        mainHandler.postDelayed(fallback, ACK_FALLBACK_DELAY_MS);
    }

    private void cancelPendingAckFallback(String ackedMsgId) {
        if (ackedMsgId == null || ackedMsgId.isEmpty()) return;
        Runnable r = pendingAckFallbacks.remove(ackedMsgId);
        if (r != null) {
            mainHandler.removeCallbacks(r);
            Log.d(TAG, "Cancelled flood fallback timer — ACK received for " + ackedMsgId);
        }
    }

    // ── 15-min / 50-pkt Store-and-Forward Outbox ─────────────────────────────
    private void enqueueOutbox(String msgId, String targetId, int type, byte[] data) {
        if (data == null || data.length == 0) return;
        pruneOutboxBuffer();
        if (msgId != null && !msgId.isEmpty()) {
            for (OutboxEntry existing : outboxBuffer) {
                if (msgId.equals(existing.msgId)) return;
            }
        }
        while (outboxBuffer.size() >= OUTBOX_MAX_ENTRIES) {
            outboxBuffer.poll();
        }
        OutboxEntry e = new OutboxEntry();
        e.msgId = msgId != null ? msgId : ("obx_" + System.currentTimeMillis());
        e.targetId = targetId != null ? targetId : "BROADCAST";
        e.type = type;
        e.packetBytes = data;
        e.createdAt = System.currentTimeMillis();
        outboxBuffer.add(e);
        Log.i(TAG, "Store-and-Forward queued pkt id=" + e.msgId + " target=" + e.targetId + " (outbox=" + outboxBuffer.size() + ")");
    }

    private void pruneOutboxBuffer() {
        long now = System.currentTimeMillis();
        outboxBuffer.removeIf(e -> e == null || (now - e.createdAt > OUTBOX_TTL_MS));
    }

    private void flushOutboxToBleMac(String mac, boolean isPeripheralClient) {
        pruneOutboxBuffer();
        if (outboxBuffer.isEmpty() || mac == null || mac.isEmpty()) return;
        String mappedPeer = macToNodeId.get(mac);
        int flushed = 0;
        for (OutboxEntry e : outboxBuffer) {
            boolean matches = e.targetId == null || e.targetId.isEmpty()
                    || "BROADCAST".equalsIgnoreCase(e.targetId)
                    || "GROUP_CALL".equalsIgnoreCase(e.targetId)
                    || (mappedPeer != null && mappedPeer.equalsIgnoreCase(e.targetId))
                    || outboxBuffer.size() <= 15; // multi-hop opportunistic forward
            if (!matches) continue;
            if (isPeripheralClient) {
                enqueuePeripheralWrite(mac, e.packetBytes);
            } else {
                sendBytesToSingleBleMac(mac, e.packetBytes);
            }
            flushed++;
        }
        if (flushed > 0) {
            Log.i(TAG, "Flushed " + flushed + " Store-and-Forward outbox packets to new BLE link " + mac);
        }
    }

    private void flushOutboxForNewLink(String peerId) {
        pruneOutboxBuffer();
        if (outboxBuffer.isEmpty()) return;
        for (OutboxEntry e : outboxBuffer) {
            if (!bleOnlyMode) {
                try {
                    NeerNetraWifiMeshManager.getInstance(appContext).broadcastPacketOverWifi(e.packetBytes, e.targetId, null);
                } catch (Exception ignored) {}
            }
        }
    }

    // ── Distance-Vector Gossip Beacon ────────────────────────────────────────
    private byte[] buildGossipBeaconBytes() {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            String myNodeName = getLocalNodeName(appContext, myNodeId);
            long now = System.currentTimeMillis();

            JSONObject payload = new JSONObject();
            payload.put("id", myNodeId);
            payload.put("name", myNodeName);
            payload.put("hop_count", 1);
            payload.put("battery", localBatteryPct > 0 ? localBatteryPct : 85);
            if (hasLocalGps) {
                payload.put("lat", localLat);
                payload.put("lng", localLng);
            }
            payload.put("isGossip", true);
            payload.put("isAck", true);
            JSONObject hb = buildSignedHeartbeatJson(myNodeId, myNodeName, now);
            if (hb != null) {
                payload.put("signed_hb", hb);
            }

            JSONArray neighborArray = new JSONArray();
            List<MeshRoute> eligible = new ArrayList<>();
            for (MeshRoute route : routingTable.values()) {
                if (route == null || route.peerId == null) continue;
                if (route.peerId.equalsIgnoreCase(myNodeId) || isRawMacAddress(route.peerId) || isTestOrSimulatedPeer(route.peerId, route.name)) continue;
                if (now - route.lastSeen > ROUTE_MAX_AGE_MS) continue;
                eligible.add(route);
            }
            // Prioritize SOS -> direct 1-hop -> freshest routes; rotate overflow round-robin so all 500 peers propagate without beacon bloat!
            eligible.sort((a, b) -> {
                int as = "SOS".equals(a.status) ? 0 : 1;
                int bs = "SOS".equals(b.status) ? 0 : 1;
                if (as != bs) return Integer.compare(as, bs);
                if (a.hopCount != b.hopCount) return Integer.compare(a.hopCount, b.hopCount);
                return Long.compare(b.lastSeen, a.lastSeen);
            });
            List<MeshRoute> selected = new ArrayList<>();
            int fixedCount = Math.min(eligible.size(), 12);
            for (int i = 0; i < fixedCount; i++) selected.add(eligible.get(i));
            if (eligible.size() > fixedCount && selected.size() < GOSSIP_MAX_NEIGHBORS) {
                int rem = eligible.size() - fixedCount;
                int slice = Math.min(rem, GOSSIP_MAX_NEIGHBORS - selected.size());
                int start = Math.floorMod(gossipCursor.getAndAdd(slice), rem);
                for (int i = 0; i < slice; i++) {
                    selected.add(eligible.get(fixedCount + ((start + i) % rem)));
                }
            }
            for (MeshRoute route : selected) {
                JSONObject n = new JSONObject();
                n.put("peer_id", route.peerId);
                n.put("name", route.name);
                n.put("hop_count", route.hopCount);
                n.put("next_hop", route.nextHop);
                n.put("last_seen", route.lastSeen);
                n.put("lat", route.lat);
                n.put("lng", route.lng);
                n.put("battery", route.battery > 0 ? route.battery : 85);
                String st = (now - route.lastSeen > 240_000L && !"SOS".equals(route.status)) ? "IDLE" : (route.status != null ? route.status : "SAFE");
                n.put("status", st);
                PeerHealth ph = peerHealthMap.get(route.peerId);
                if (ph != null) {
                    n.put("witness_ts", ph.lastSeenMs);
                    n.put("rssi", ph.lastRssiDbm);
                }
                neighborArray.put(n);
            }
            payload.put("neighbors", neighborArray);

            String msgId = "gossip_" + myNodeId + "_" + now + "_" + (System.nanoTime() & 0xFFFF);
            JSONObject envelope = new JSONObject();
            envelope.put("t", PKT_HELLO);
            envelope.put("type", "GOSSIP");
            envelope.put("m", msgId);
            envelope.put("s", myNodeId);
            envelope.put("name", myNodeName);
            envelope.put("sn", myNodeName);
            envelope.put("d", "BROADCAST");
            envelope.put("ttl", 7);
            envelope.put("p", payload.toString());
            envelope.put("neighbors", neighborArray);
            return envelope.toString().getBytes(StandardCharsets.UTF_8);
        } catch (Exception e) {
            Log.w(TAG, "buildGossipBeaconBytes error: " + e.getMessage());
            return null;
        }
    }

    public void broadcastGossipBeacon() {
        byte[] bytes = buildGossipBeaconBytes();
        if (bytes != null) {
            sendBytesToAllTransports(bytes, null, null);
        }
    }

    // ── Incoming GATT Server Callbacks ───────────────────────────────────────
    private final BluetoothGattServerCallback gattServerCallback = new BluetoothGattServerCallback() {
        private final ByteArrayOutputStream prepareWriteBuffer = new ByteArrayOutputStream();

        @Override
        public void onConnectionStateChange(BluetoothDevice device, int status, int newState) {
            String addr = device.getAddress();
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                Log.i(TAG, "Central connected to our GATT server: " + addr);
                cancelPendingReverseConnect(addr);
                synchronized (connectedCentrals) {
                    boolean exists = false;
                    for (BluetoothDevice d : connectedCentrals) {
                        if (addr.equalsIgnoreCase(d.getAddress())) { exists = true; break; }
                    }
                    if (!exists) connectedCentrals.add(device);
                }
                emitEventToReactNative("onCentralConnected", addr);
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                Log.i(TAG, "Central disconnected from our GATT server: " + addr);
                notificationTimeoutCounts.remove(addr);
                Runnable wd = notificationWatchdogs.remove(addr);
                if (wd != null) mainHandler.removeCallbacks(wd);
                deviceMtus.remove(addr);
                notificationQueues.remove(addr);
                isNotifying.remove(addr);
                synchronized (connectedCentrals) {
                    connectedCentrals.removeIf(d -> addr.equalsIgnoreCase(d.getAddress()));
                }
                emitEventToReactNative("onCentralDisconnected", addr);
            }
        }

        @Override
        public void onMtuChanged(BluetoothDevice device, int mtu) {
            Log.i(TAG, "Central MTU negotiated " + device.getAddress() + " -> " + mtu);
            deviceMtus.put(device.getAddress(), Math.max(mtu, 23));
        }

        @Override
        public void onCharacteristicWriteRequest(BluetoothDevice device, int requestId,
                BluetoothGattCharacteristic characteristic, boolean preparedWrite,
                boolean responseNeeded, int offset, byte[] value) {
            if (WRITE_CHAR_UUID.equals(characteristic.getUuid())) {
                if (preparedWrite) {
                    if (value != null) prepareWriteBuffer.write(value, 0, value.length);
                    if (responseNeeded && gattServer != null) {
                        gattServer.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value);
                    }
                    return;
                }
                if (value != null && value.length > 0) {
                    handleIncomingRawOrSlicedWrite(device.getAddress(), value);
                }
            }
            if (responseNeeded && gattServer != null) {
                gattServer.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null);
            }
        }

        @Override
        public void onNotificationSent(BluetoothDevice device, int status) {
            if (device == null) return;
            String addr = device.getAddress();
            notificationTimeoutCounts.remove(addr);
            Runnable wd = notificationWatchdogs.remove(addr);
            if (wd != null) mainHandler.removeCallbacks(wd);
            synchronized (isNotifying) {
                isNotifying.put(addr, false);
            }
            processNextNotification(device);
        }

        @Override
        public void onDescriptorWriteRequest(BluetoothDevice device, int requestId,
                BluetoothGattDescriptor descriptor, boolean preparedWrite,
                boolean responseNeeded, int offset, byte[] value) {
            if (CLIENT_CONFIG_UUID.equals(descriptor.getUuid())) {
                descriptor.setValue(value);
                Log.i(TAG, "Central subscribed CCCD: " + device.getAddress());
                // Immediately share our HELLO/gossip so peer learns our canonical ID and routes
                mainHandler.postDelayed(() -> {
                    byte[] helloBytes = buildGossipBeaconBytes();
                    if (helloBytes != null) enqueueCentralNotification(device, helloBytes);
                    flushOutboxToBleMac(device.getAddress(), false);
                    if (dtnState == DtnState.ACTIVE_EMERGENCY_CACHE || hasDirtyDtnEntries()) {
                        byte[] digest = buildCacheDigestBytes();
                        if (digest != null) enqueueCentralNotification(device, digest);
                    }
                }, 150);
            }
            if (responseNeeded && gattServer != null) {
                gattServer.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, value);
            }
        }

        @Override
        public void onDescriptorReadRequest(BluetoothDevice device, int requestId, int offset, BluetoothGattDescriptor descriptor) {
            byte[] val = descriptor.getValue();
            if (val == null) val = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE;
            if (gattServer != null) gattServer.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, offset, val);
        }

        @Override
        public void onExecuteWrite(BluetoothDevice device, int requestId, boolean execute) {
            if (execute) {
                byte[] fullData = prepareWriteBuffer.toByteArray();
                prepareWriteBuffer.reset();
                if (fullData.length > 0) handleIncomingPacketFromAnyTransport(device.getAddress(), fullData);
            } else {
                prepareWriteBuffer.reset();
            }
            if (gattServer != null) gattServer.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null);
        }
    };

    // ── Slice Reassembly (0x53 standard & 0x54 extended) ─────────────────────
    private void handleIncomingRawOrSlicedWrite(String deviceAddress, byte[] value) {
        try {
            long now = System.currentTimeMillis();
            for (Map.Entry<String, Long> entry : new ArrayList<>(incomingWriteTimestamps.entrySet())) {
                if (now - entry.getValue() > 30_000L) {
                    incomingWriteBuffers.remove(entry.getKey());
                    incomingWriteTotals.remove(entry.getKey());
                    incomingWriteTimestamps.remove(entry.getKey());
                }
            }

            if (value.length >= 4 && value[0] == (byte) 0x53) {
                int pktId = value[1] & 0xFF;
                int seq = value[2] & 0xFF;
                int total = value[3] & 0xFF;
                if (total > 1 && seq < total) {
                    reassembleSlice(deviceAddress, "S_" + deviceAddress + "_" + pktId, seq, total, value, 4, now);
                    return;
                }
            } else if (value.length >= 6 && value[0] == (byte) 0x54) {
                int pktId = value[1] & 0xFF;
                int seq = ((value[2] & 0xFF) << 8) | (value[3] & 0xFF);
                int total = ((value[4] & 0xFF) << 8) | (value[5] & 0xFF);
                if (total > 1 && seq < total) {
                    reassembleSlice(deviceAddress, "X_" + deviceAddress + "_" + pktId, seq, total, value, 6, now);
                    return;
                }
            }
            handleIncomingPacketFromAnyTransport(deviceAddress, value);
        } catch (Exception e) {
            Log.e(TAG, "handleIncomingRawOrSlicedWrite error: " + e.getMessage());
        }
    }

    private void reassembleSlice(String deviceAddress, String bufferKey, int seq, int total, byte[] frame, int headerLen, long now) {
        Map<Integer, byte[]> buffer = incomingWriteBuffers.computeIfAbsent(bufferKey, k -> {
            incomingWriteTotals.put(bufferKey, total);
            incomingWriteTimestamps.put(bufferKey, now);
            return new ConcurrentHashMap<>();
        });
        int sliceLen = frame.length - headerLen;
        byte[] sliceData = new byte[sliceLen];
        System.arraycopy(frame, headerLen, sliceData, 0, sliceLen);
        buffer.put(seq, sliceData);

        if (buffer.size() >= total) {
            ByteArrayOutputStream fullOut = new ByteArrayOutputStream();
            for (int s = 0; s < total; s++) {
                byte[] part = buffer.get(s);
                if (part != null) fullOut.write(part, 0, part.length);
            }
            incomingWriteBuffers.remove(bufferKey);
            incomingWriteTotals.remove(bufferKey);
            incomingWriteTimestamps.remove(bufferKey);
            handleIncomingPacketFromAnyTransport(deviceAddress, fullOut.toByteArray());
        }
    }

    // ── Core Packet Ingest, Routing, Alerting, & Multi-Hop Relay ─────────────
    public void clearMessageCache() {
        seenMessageIds.clear();
    }

    private void pruneExpiredState() {
        long now = System.currentTimeMillis();
        for (Map.Entry<String, Long> e : new ArrayList<>(seenMessageIds.entrySet())) {
            if (now - e.getValue() > DEDUP_TTL_MS) seenMessageIds.remove(e.getKey());
        }
        if (seenMessageIds.size() > DEDUP_MAX_ENTRIES) {
            List<Map.Entry<String, Long>> list = new ArrayList<>(seenMessageIds.entrySet());
            list.sort(Map.Entry.comparingByValue());
            int drop = seenMessageIds.size() - (DEDUP_MAX_ENTRIES / 2);
            for (int i = 0; i < drop && i < list.size(); i++) {
                seenMessageIds.remove(list.get(i).getKey());
            }
        }
        pruneSensorReports(tremorReportsBySector, now, LANDSLIDE_WINDOW_MS);
        pruneSensorReports(collapseReportsBySector, now, COLLAPSE_WINDOW_MS);
        for (String mid : new ArrayList<>(relayHeardCounts.keySet())) {
            if (!seenMessageIds.containsKey(mid)) {
                relayHeardCounts.remove(mid);
                relayHeardFromLinks.remove(mid);
            }
        }
    }

    private void pruneSensorReports(Map<String, Map<String, SensorReportEntry>> store, long now, long windowMs) {
        for (Map.Entry<String, Map<String, SensorReportEntry>> secEntry : new ArrayList<>(store.entrySet())) {
            Map<String, SensorReportEntry> m = secEntry.getValue();
            if (m == null) { store.remove(secEntry.getKey()); continue; }
            for (Map.Entry<String, SensorReportEntry> rep : new ArrayList<>(m.entrySet())) {
                if (now - rep.getValue().timestamp > windowMs) m.remove(rep.getKey());
            }
            if (m.isEmpty()) store.remove(secEntry.getKey());
        }
    }

    private static int parsePacketType(JSONObject packet) {
        int type = packet.optInt("t", -1);
        if (type != -1) return type;
        String typeStr = packet.optString("type", "").trim().toUpperCase(Locale.US);
        switch (typeStr) {
            case "HELLO": case "GOSSIP": case "BEACON": return PKT_HELLO;
            case "CHAT": return PKT_CHAT;
            case "SOS": return PKT_SOS;
            case "SAFE": return PKT_SAFE;
            case "ACK": return PKT_ACK;
            case "MESH_CALL_REQ": case "CALL_REQUEST": case "CALL_REQ": return PKT_CALL_REQ;
            case "CALL_ACCEPT": return PKT_CALL_ACCEPT;
            case "CALL_DECLINE": return PKT_CALL_DECLINE;
            case "CALL_END": return PKT_CALL_END;
            case "VOICE_BURST": case "VOICE": return PKT_VOICE_BURST;
            case "TREMOR_REPORT": return PKT_TREMOR_REPORT;
            case "COLLAPSE_REPORT": return PKT_COLLAPSE_REPORT;
            case "QUORUM_ALERT": return PKT_QUORUM_ALERT;
            case "CACHE_DIGEST": return PKT_CACHE_DIGEST;
            case "CACHE_DELTA": return PKT_CACHE_DELTA;
            case "CACHE_ACK": return PKT_CACHE_ACK;
            case "CACHE_CLEAR": return PKT_CACHE_CLEAR;
            case "SILENT_WITNESS": return PKT_SILENT_WITNESS;
            default: return -1;
        }
    }

    private static String firstNonEmpty(String... vals) {
        for (String v : vals) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return "";
    }

    public void handleIncomingPacketFromAnyTransport(String fromTransportOrDevice, byte[] fullBytes) {
        if (fullBytes == null || fullBytes.length == 0) return;
        if (fullBytes.length >= 4 && (fullBytes[0] == (byte) 0x53 || fullBytes[0] == (byte) 0x54)) {
            handleIncomingRawOrSlicedWrite(fromTransportOrDevice, fullBytes);
            return;
        }

        try {
            long now = System.currentTimeMillis();
            if (seenMessageIds.size() > DEDUP_MAX_ENTRIES) pruneExpiredState();

            String decoded = new String(fullBytes, StandardCharsets.UTF_8).trim();
            if (!decoded.startsWith("{")) {
                try {
                    byte[] b64 = android.util.Base64.decode(decoded, android.util.Base64.NO_WRAP);
                    String tryJson = new String(b64, StandardCharsets.UTF_8).trim();
                    if (tryJson.startsWith("{")) decoded = tryJson;
                } catch (Exception ignored) {}
            }
            if (decoded.contains("%7B") || decoded.contains("%22")) {
                try { decoded = java.net.URLDecoder.decode(decoded, "UTF-8"); } catch (Exception ignored) {}
            }
            if (!decoded.startsWith("{")) return;

            JSONObject packet = new JSONObject(decoded);
            int type = parsePacketType(packet);
            JSONObject payloadObj = parsePayloadObj(packet);

            String msgId = firstNonEmpty(packet.optString("m", ""), packet.optString("msg_id", ""), packet.optString("call_id", ""));
            String senderId = firstNonEmpty(
                packet.optString("s", ""),
                packet.optString("origin_id", ""),
                packet.optString("from", ""),
                payloadObj != null ? payloadObj.optString("callerNodeId", "") : "",
                payloadObj != null ? payloadObj.optString("callerId", "") : "",
                payloadObj != null ? payloadObj.optString("senderId", "") : ""
            );
            String senderName = firstNonEmpty(
                packet.optString("sn", ""),
                packet.optString("name", ""),
                packet.optString("caller_name", ""),
                payloadObj != null ? payloadObj.optString("callerName", "") : "",
                payloadObj != null ? payloadObj.optString("senderName", "") : "",
                payloadObj != null ? payloadObj.optString("name", "") : ""
            );
            String targetId = firstNonEmpty(
                packet.optString("d", ""),
                packet.optString("dest_id", ""),
                packet.optString("to", ""),
                payloadObj != null ? payloadObj.optString("targetId", "") : "",
                payloadObj != null ? payloadObj.optString("targetNodeId", "") : "",
                "BROADCAST"
            );
            int ttl = packet.optInt("ttl", 1);

            if (msgId.isEmpty()) {
                msgId = "m_" + type + "_" + senderId + "_" + (now / 250) + "_" + Math.abs(decoded.hashCode());
            }

            String myNodeId = getOrCreateLocalNodeId(appContext);
            String myNodeName = getLocalNodeName(appContext, myNodeId);

            // Strict exact-ID self-echo rejection (never drop another phone sharing a model/default name!)
            if (!senderId.isEmpty() && senderId.equalsIgnoreCase(myNodeId)) {
                return;
            }
            if (isTestOrSimulatedPeer(senderId, senderName)) {
                return;
            }

            // Cycle detection using compact 8-char path suffix (0.003% collision across 500 phones) or full ID
            String myPathToken = pathToken(myNodeId);
            JSONArray existingPath = packet.optJSONArray("path");
            if (existingPath != null) {
                for (int i = 0; i < existingPath.length(); i++) {
                    String pEntry = existingPath.optString(i, "");
                    if (myNodeId.equalsIgnoreCase(pEntry) || myPathToken.equalsIgnoreCase(pEntry)) {
                        return;
                    }
                }
            }

            // Dedup cache check (5 min / 5000 entries) + Meshtastic/Trickle overhear suppression!
            if (seenMessageIds.containsKey(msgId)) {
                if (type == PKT_HELLO && !senderId.isEmpty()) {
                    MeshRoute dr = routingTable.get(senderId);
                    if (dr != null) {
                        dr.lastSeen = now;
                        emitPeerFound(senderId, dr.name, -60, dr.hopCount, dr.hopCount <= 1 ? 45 : dr.hopCount * 200,
                                (fromTransportOrDevice != null && !fromTransportOrDevice.startsWith("wifi:")) ? fromTransportOrDevice : null,
                                (fromTransportOrDevice != null && fromTransportOrDevice.startsWith("wifi:")) ? "wifi" : "ble");
                    }
                } else if (type != PKT_HELLO && type != PKT_CACHE_DIGEST && type != PKT_CACHE_DELTA) {
                    int heard = relayHeardCounts.computeIfAbsent(msgId, k -> new AtomicInteger(0)).incrementAndGet();
                    if (fromTransportOrDevice != null && !fromTransportOrDevice.isEmpty()) {
                        relayHeardFromLinks.computeIfAbsent(msgId, k -> Collections.newSetFromMap(new ConcurrentHashMap<>())).add(fromTransportOrDevice);
                    }
                    int kThreshold = (type == PKT_SOS || type == PKT_QUORUM_ALERT || type == PKT_CALL_REQ || type == PKT_CACHE_ACK || type == PKT_CACHE_CLEAR || type == PKT_SILENT_WITNESS) ? 3 : MANAGED_FLOOD_K;
                    // Only suppress when we have dense surroundings (>= 4 active links); edge/bridge nodes always relay!
                    if (heard >= kThreshold && getConnectedLinkCount() >= 4) {
                        Runnable pending = pendingManagedRelays.remove(msgId);
                        if (pending != null) {
                            mainHandler.removeCallbacks(pending);
                            managedSuppressedCount.incrementAndGet();
                            Log.d(TAG, "Managed flood suppressed redundant relay for " + msgId + " (heard=" + heard + ")");
                        }
                    }
                }
                return;
            }
            seenMessageIds.put(msgId, now);
            if (fromTransportOrDevice != null && !fromTransportOrDevice.isEmpty()) {
                relayHeardCounts.computeIfAbsent(msgId, k -> new AtomicInteger(1));
                relayHeardFromLinks.computeIfAbsent(msgId, k -> Collections.newSetFromMap(new ConcurrentHashMap<>())).add(fromTransportOrDevice);
            }

            // Update transport -> canonical nodeId map
            lastRxTimestampMs = now;
            boolean isBleSource = fromTransportOrDevice != null && !fromTransportOrDevice.startsWith("wifi:") && !fromTransportOrDevice.startsWith("wifi_aware");
            if (isBleSource && !senderId.isEmpty() && !isRawMacAddress(senderId) && (existingPath == null || existingPath.length() == 0)) {
                macToNodeId.put(fromTransportOrDevice, senderId);
                nodeIdToMac.put(senderId, fromTransportOrDevice);
                pendingMacPeers.remove(fromTransportOrDevice);
            } else if (fromTransportOrDevice != null && fromTransportOrDevice.startsWith("wifi:") && !senderId.isEmpty()) {
                try {
                    String ipStr = fromTransportOrDevice.substring(5);
                    NeerNetraWifiMeshManager.getInstance(appContext).registerPeerIp(senderId, java.net.InetAddress.getByName(ipStr));
                } catch (Exception ignored) {}
            }

            // Update direct/multi-hop routing table entry for sender
            if (!senderId.isEmpty() && !isRawMacAddress(senderId)) {
                int pktHops = (type == PKT_HELLO || existingPath == null || existingPath.length() == 0) ? 1 : (existingPath.length() + 1);
                MeshRoute dr = routingTable.get(senderId);
                if (dr == null) dr = new MeshRoute();
                dr.peerId = senderId;
                if (!senderName.isEmpty() && (!isDefaultGenericName(senderName) || dr.name == null || isDefaultGenericName(dr.name))) {
                    dr.name = senderName;
                } else if (dr.name == null || dr.name.isEmpty()) {
                    dr.name = "Citizen [" + idSuffix(senderId) + "]";
                }
                if (pktHops == 1 || dr.hopCount <= 0 || pktHops < dr.hopCount || (now - dr.lastSeen > 120_000L)) {
                    dr.hopCount = pktHops;
                    dr.nextHop = (isBleSource && pktHops == 1) ? fromTransportOrDevice : senderId;
                }
                dr.lastSeen = now;
                if (payloadObj != null) {
                    double pLat = payloadObj.optDouble("lat", 0.0);
                    double pLng = payloadObj.optDouble("lng", 0.0);
                    if (Math.abs(pLat) > 0.001 || Math.abs(pLng) > 0.001) {
                        dr.lat = pLat;
                        dr.lng = pLng;
                    }
                    int bat = payloadObj.optInt("battery", 0);
                    if (bat > 0) dr.battery = bat;
                }
                dr.status = (type == PKT_SOS) ? "SOS" : "SAFE";
                routingTable.put(senderId, dr);
                persistRoutingTable();

                emitPeerFound(senderId, dr.name, -60 - (dr.hopCount > 1 ? dr.hopCount * 5 : 0),
                        dr.hopCount, dr.hopCount <= 1 ? 45 : dr.hopCount * 200,
                        isBleSource ? fromTransportOrDevice : null,
                        isBleSource ? "ble" : "wifi");

                // Hybrid Phi-Accrual + SWIM: record direct contact & auto-recover any silent entry
                if (type != PKT_SILENT_WITNESS) {
                    int rxRssi = isBleSource && fromTransportOrDevice != null
                        ? peerRssiByMac.getOrDefault(fromTransportOrDevice, -65)
                        : -60;
                    if (existingPath == null || existingPath.length() == 0) {
                        recordPeerContact(senderId, dr.name, rxRssi, dr.lat, dr.lng, dr.battery > 0 ? dr.battery : 85, now);
                    }
                    if (payloadObj != null) {
                        JSONObject hbObj = payloadObj.optJSONObject("signed_hb");
                        if (hbObj != null) {
                            recordSignedHeartbeatForPeer(senderId, hbObj);
                        }
                    }
                    if (silentLedger.containsKey(senderId)) {
                        recoverSilentPeer(senderId, type == PKT_SAFE ? "PKT_SAFE" : "PACKET_RX");
                    }
                }
            }

            // Ingest Bellman-Ford distance-vector gossip neighbors
            ingestGossipNeighbors(packet, payloadObj, senderId, myNodeId, now);

            // Deterministic exact targeting check
            boolean isGroupOrBroadcast = targetId.isEmpty() || "BROADCAST".equalsIgnoreCase(targetId) || "GROUP_CALL".equalsIgnoreCase(targetId);
            boolean isStrictlyForMe = !isGroupOrBroadcast && (
                targetId.equalsIgnoreCase(myNodeId)
                || targetId.equalsIgnoreCase("self")
                || targetId.equalsIgnoreCase("me")
                || (!isDefaultGenericName(myNodeName) && targetId.equalsIgnoreCase(myNodeName))
            );

            // 1. Handle packet natively (24/7 even when RN app is closed/locked!)
            handleNativePacketAction(fromTransportOrDevice, packet, payloadObj, type, msgId, senderId, senderName, targetId, isGroupOrBroadcast, isStrictlyForMe, myNodeId);

            // 2. Forward raw packet to React Native JS if alive
            byte[] normalizedBytes = packet.toString().getBytes(StandardCharsets.UTF_8);
            String base64 = android.util.Base64.encodeToString(normalizedBytes, android.util.Base64.NO_WRAP);
            WritableMap params = Arguments.createMap();
            params.putString("fromDevice", fromTransportOrDevice != null ? fromTransportOrDevice : "mesh");
            params.putString("data", base64);
            emitEventMapToReactNative("onPacketReceived", params);

            // 3. Multi-Hop Relay (skip 1-hop HELLO/GOSSIP, 1-hop CACHE_DIGEST, hop-by-hop CACHE_DELTA, and packets strictly destined for us!)
            if (ttl > 1 && type != PKT_HELLO && type != PKT_CACHE_DIGEST && type != PKT_CACHE_DELTA && !isStrictlyForMe) {
                int newTtl = ttl - 1;
                packet.put("ttl", newTtl);

                JSONArray pathArr = existingPath != null ? existingPath : new JSONArray();
                if (pathArr.length() == 0 && !senderId.isEmpty()) {
                    pathArr.put(pathToken(senderId));
                }
                if (pathArr.length() < MAX_HOP_COUNT) {
                    pathArr.put(myPathToken);
                }
                packet.put("path", pathArr);

                final byte[] relayedBytes = packet.toString().getBytes(StandardCharsets.UTF_8);
                if (isGroupOrBroadcast) {
                    // Meshtastic RSSI-weighted Managed Flood contention window (outer edge nodes win race!)
                    int srcRssi = (fromTransportOrDevice != null) ? peerRssiByMac.getOrDefault(fromTransportOrDevice, -75) : -75;
                    // Stronger RSSI (closer, e.g. -45 dBm) waits longer; weaker RSSI (farther, e.g. -95 dBm) goes first!
                    int rssiWeightMs = Math.max(0, Math.min(180, (srcRssi + 100) * 3));
                    int jitterMs = SECURE_RANDOM.nextInt(90);
                    int delayMs = 45 + rssiWeightMs + jitterMs;
                    final String fMsgId = msgId;
                    final String fFrom = fromTransportOrDevice;
                    Runnable relayTask = () -> {
                        pendingManagedRelays.remove(fMsgId);
                        Set<String> excludeSet = relayHeardFromLinks.getOrDefault(fMsgId, Collections.emptySet());
                        int bleSent = floodBytesExcludingSet(relayedBytes, fFrom, excludeSet);
                        if (!bleOnlyMode) {
                            try {
                                String excludeIp = (fFrom != null && fFrom.startsWith("wifi:")) ? fFrom.substring(5) : null;
                                NeerNetraWifiMeshManager wifi = NeerNetraWifiMeshManager.getInstance(appContext);
                                if (wifi.isWifiMeshEnabled()) {
                                    wifi.broadcastPacketOverWifi(relayedBytes, null, excludeIp);
                                }
                            } catch (Exception ignored) {}
                        }
                        Log.i(TAG, "Managed flood relay pkt type=" + type + " id=" + fMsgId + " ttl " + ttl + "->" + newTtl + " links=" + bleSent);
                    };
                    Runnable oldRelay = pendingManagedRelays.put(msgId, relayTask);
                    if (oldRelay != null) mainHandler.removeCallbacks(oldRelay);
                    mainHandler.postDelayed(relayTask, delayMs);
                } else {
                    // Private 1-to-1 call/chat: directed nextHop first + 1.2s ACK fallback!
                    Log.i(TAG, "Directed relay pkt type=" + type + " id=" + msgId + " target=" + targetId + " ttl " + ttl + "->" + newTtl + " (hops=" + pathArr.length() + ")");
                    sendBytesToAllTransports(relayedBytes, fromTransportOrDevice, targetId);
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "handleIncomingPacketFromAnyTransport error: " + e.getMessage());
        }
    }

    private int floodBytesExcludingSet(byte[] data, String sourceExclude, Set<String> heardExclude) {
        int bleSent = 0;
        if (notifyCharacteristic != null && gattServer != null) {
            List<BluetoothDevice> snapshot;
            synchronized (connectedCentrals) {
                snapshot = new ArrayList<>(connectedCentrals);
            }
            for (BluetoothDevice device : snapshot) {
                String addr = device.getAddress();
                if (sourceExclude != null && sourceExclude.equalsIgnoreCase(addr)) continue;
                if (heardExclude != null && heardExclude.contains(addr)) continue;
                enqueueCentralNotification(device, data);
                bleSent++;
            }
        }
        for (String addr : new ArrayList<>(connectedPeripherals.keySet())) {
            if (sourceExclude != null && sourceExclude.equalsIgnoreCase(addr)) continue;
            if (heardExclude != null && heardExclude.contains(addr)) continue;
            if (!Boolean.TRUE.equals(peripheralReady.get(addr))) continue;
            enqueuePeripheralWrite(addr, data);
            bleSent++;
        }
        return bleSent;
    }

    private static String pathToken(String nodeId) {
        if (nodeId == null || nodeId.isEmpty()) return "00000000";
        String clean = nodeId.replace("dev_", "").replace(":", "").trim();
        return clean.length() >= 8 ? clean.substring(clean.length() - 8) : clean;
    }

    private static String gzipCompressToBase64(String raw) {
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (GZIPOutputStream gz = new GZIPOutputStream(bos)) {
                gz.write(raw.getBytes(StandardCharsets.UTF_8));
            }
            return android.util.Base64.encodeToString(bos.toByteArray(), android.util.Base64.NO_WRAP);
        } catch (Exception e) {
            return null;
        }
    }

    private static String gzipDecompressFromBase64(String b64) {
        try {
            byte[] compressed = android.util.Base64.decode(b64, android.util.Base64.NO_WRAP);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            try (GZIPInputStream gis = new GZIPInputStream(new java.io.ByteArrayInputStream(compressed))) {
                byte[] buf = new byte[1024];
                int n;
                while ((n = gis.read(buf)) != -1) bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    private static int fnv1aBucket(String id, int bucketCount) {
        int h = 0x811c9dc5;
        for (int i = 0; i < id.length(); i++) {
            h ^= id.charAt(i);
            h *= 0x01000193;
        }
        return (h & 0x7fffffff) % bucketCount;
    }

    private static JSONObject parsePayloadObj(JSONObject packet) {
        JSONObject pObj = packet.optJSONObject("p");
        if (pObj != null) return pObj;
        String pStr = packet.optString("p", "");
        if (packet.optInt("z", 0) == 1 && !pStr.isEmpty()) {
            String inflated = gzipDecompressFromBase64(pStr);
            if (inflated != null && inflated.startsWith("{")) {
                try { return new JSONObject(inflated); } catch (Exception ignored) {}
            }
        }
        if (pStr.startsWith("{")) {
            try { return new JSONObject(pStr); } catch (Exception ignored) {}
        }
        return null;
    }

    private void ingestGossipNeighbors(JSONObject packet, JSONObject payloadObj, String senderId, String myNodeId, long now) {
        JSONArray neighbors = packet.optJSONArray("neighbors");
        if (neighbors == null && payloadObj != null) {
            neighbors = payloadObj.optJSONArray("neighbors");
        }
        if (neighbors == null) return;
        for (int i = 0; i < neighbors.length(); i++) {
            JSONObject n = neighbors.optJSONObject(i);
            if (n == null) continue;
            String nId = firstNonEmpty(n.optString("peer_id", ""), n.optString("id", ""));
            String nName = n.optString("name", "");
            if (nId.isEmpty() || isRawMacAddress(nId) || nId.equalsIgnoreCase(myNodeId) || isTestOrSimulatedPeer(nId, nName)) continue;
            int nHop = n.optInt("hop_count", n.optInt("hops", 1)) + 1;
            if (nHop > MAX_HOP_COUNT) continue;
            MeshRoute existing = routingTable.get(nId);
            boolean isFreshDirect = existing != null && existing.hopCount == 1 && (now - existing.lastSeen < 180_000L);
            boolean shouldUpdate = (existing == null)
                    || (!isFreshDirect && (nHop < existing.hopCount || (existing.nextHop != null && existing.nextHop.equals(senderId)) || (now - existing.lastSeen > 180_000L)));
            if (shouldUpdate) {
                MeshRoute rr = existing != null ? existing : new MeshRoute();
                rr.peerId = nId;
                rr.name = !nName.isEmpty() ? nName : (rr.name != null ? rr.name : "Citizen [" + idSuffix(nId) + "]");
                rr.hopCount = nHop;
                rr.nextHop = senderId;
                rr.lastSeen = now;
                rr.lat = n.optDouble("lat", rr.lat);
                rr.lng = n.optDouble("lng", rr.lng);
                rr.battery = n.optInt("battery", 80);
                rr.status = n.optString("status", "SAFE");
                routingTable.put(nId, rr);
                persistRoutingTable();
                emitPeerFound(nId, rr.name, -70 - (nHop * 5), nHop, nHop * 200, null, "mesh_relay");
            }
            long witnessTs = n.optLong("witness_ts", 0L);
            if (witnessTs > 0L) {
                applyPeerWitness(nId, senderId, witnessTs);
            }
        }
    }

    private void handleNativePacketAction(
            String fromTransport,
            JSONObject packet,
            JSONObject payloadObj,
            int type,
            String msgId,
            String senderId,
            String senderName,
            String targetId,
            boolean isGroupOrBroadcast,
            boolean isStrictlyForMe,
            String myNodeId
    ) {
        String effectiveName = senderName.isEmpty() ? ("Citizen [" + idSuffix(senderId) + "]") : senderName;
        String effectiveCallerId = senderId.isEmpty() ? (fromTransport != null ? fromTransport : "unknown") : senderId;
        String callId = firstNonEmpty(
            packet.optString("call_id", ""),
            payloadObj != null ? payloadObj.optString("callId", "") : "",
            msgId
        );

        switch (type) {
            case PKT_ACK: {
                String ackedMsgId = firstNonEmpty(
                    payloadObj != null ? payloadObj.optString("ackedMsgId", "") : "",
                    packet.optString("ackedMsgId", "")
                );
                String ackStatus = payloadObj != null ? payloadObj.optString("status", "DELIVERED") : "DELIVERED";
                if (!ackedMsgId.isEmpty()) {
                    cancelPendingAckFallback(ackedMsgId);
                    outboxBuffer.removeIf(e -> ackedMsgId.equals(e.msgId));
                    try {
                        WritableMap map = Arguments.createMap();
                        map.putString("ackedMsgId", ackedMsgId);
                        map.putString("fromId", senderId);
                        map.putString("status", ackStatus);
                        emitEventMapToReactNative("onNativeMessageAck", map);
                    } catch (Exception ignored) {}
                }
                break;
            }

            case PKT_CALL_DECLINE:
            case PKT_CALL_END: {
                // Scoped termination: ONLY dismiss if addressed to us OR matches our active call caller/callId!
                String activeCallerId = NeerNetraMeshService.getActiveIncomingCallerId();
                String activeCallId = NeerNetraMeshService.getActiveIncomingCallId();
                boolean isGroupCallActive = NeerNetraMeshService.isActiveIncomingGroupCall();

                boolean matchesActiveCaller = !activeCallerId.isEmpty() && senderId.equalsIgnoreCase(activeCallerId);
                boolean matchesActiveCallId = !activeCallId.isEmpty() && callId.equalsIgnoreCase(activeCallId);
                boolean matchesGroupEnd = isGroupOrBroadcast && isGroupCallActive && ("GROUP_CALL".equalsIgnoreCase(targetId) || "BROADCAST".equalsIgnoreCase(targetId));

                if (!isStrictlyForMe && !matchesActiveCaller && !matchesActiveCallId && !matchesGroupEnd) {
                    Log.i(TAG, "Ignoring unrelated CALL_END/DECLINE from " + senderId + " -> " + targetId + " (relaying silently)");
                    return;
                }
                Log.i(TAG, "Scoped CALL_END/DECLINE matched us — dismissing call cleanly");
                NeerNetraMeshService.clearActiveCallUIAndAudio(appContext);
                break;
            }

            case PKT_CALL_REQ: {
                boolean isGroup = "GROUP_CALL".equalsIgnoreCase(targetId)
                        || (payloadObj != null && payloadObj.optBoolean("isGroupCall", false))
                        || packet.optBoolean("isGroupCall", false)
                        || isGroupOrBroadcast;

                // Intermediate relay nodes MUST stay silent on private 1-to-1 calls!
                if (!isGroup && !isStrictlyForMe) {
                    Log.i(TAG, "Private CALL_REQ addressed to " + targetId + " (not us: " + myNodeId + "). Relaying silently without ringing.");
                    return;
                }

                // Send delivery ACK back across mesh (TTL 20) so caller gets immediate confirmation
                if (!senderId.isEmpty()) {
                    sendMeshAck(senderId, msgId, callId, "RINGING");
                }

                Bundle b = new Bundle();
                b.putString("caller_name", effectiveName);
                b.putBoolean("is_group_call", isGroup);
                b.putString("caller_id", effectiveCallerId);
                b.putString("call_id", callId);

                NeerNetraMeshService.wakeScreenAndShowNotification(
                    appContext,
                    isGroup ? "🚨 GROUP EMERGENCY CALL" : "📞 INCOMING EMERGENCY CALL",
                    effectiveName + " is calling via NeerNetra mesh...",
                    isGroup ? "GROUP_CALL" : "CALL_REQ",
                    b
                );
                break;
            }

            case PKT_CHAT: {
                if (!isGroupOrBroadcast && !isStrictlyForMe) {
                    Log.i(TAG, "Relaying private chat for " + targetId + " silently");
                    return;
                }
                if (isStrictlyForMe && !senderId.isEmpty()) {
                    sendMeshAck(senderId, msgId, "", "DELIVERED");
                }
                String text = payloadObj != null ? payloadObj.optString("text", "") : packet.optString("text", "");
                if (!text.isEmpty()) {
                    NeerNetraMeshService.showChatNotification(appContext, effectiveName, text);
                }
                break;
            }

            case PKT_SOS: {
                // Single-SOS privacy rule: cache & relay victim's record and auto-arm DTN cache if offline
                recordSosForDtn(effectiveCallerId, effectiveName, payloadObj);
                if (!hasValidatedInternet) {
                    setZoneDisasterActive(true, "PEER_SOS");
                }
                String notes = payloadObj != null ? payloadObj.optString("notes", "Emergency SOS received over mesh!") : "Emergency SOS received over mesh!";
                Bundle b = new Bundle();
                b.putString("caller_id", effectiveCallerId);
                b.putString("caller_name", effectiveName);
                NeerNetraMeshService.wakeScreenAndShowNotification(
                    appContext,
                    "🚨 CRITICAL SOS DISTRESS BEACON",
                    effectiveName + ": " + notes,
                    "SOS_ALERT",
                    b
                );
                break;
            }

            case PKT_VOICE_BURST: {
                // Play private voice bursts STRICTLY on the addressed peer (never on unknown relays!)
                boolean isGroup = isGroupOrBroadcast
                        || (payloadObj != null && payloadObj.optBoolean("isGroupCall", false))
                        || packet.optBoolean("isGroupCall", false);
                if (!isGroup && !isStrictlyForMe) {
                    return;
                }
                String audioData = firstNonEmpty(
                    payloadObj != null ? payloadObj.optString("audio", "") : "",
                    packet.optString("audio", "")
                );
                if (!audioData.isEmpty()) {
                    NeerNetraGattModule.playVoiceAudioStatic(appContext, audioData);
                    try {
                        WritableMap map = Arguments.createMap();
                        map.putString("senderId", effectiveCallerId);
                        map.putString("senderName", effectiveName);
                        map.putString("audio", audioData);
                        map.putBoolean("isGroupCall", isGroup);
                        emitEventMapToReactNative("onNativeVoiceBurstReceived", map);
                    } catch (Exception ignored) {}
                }
                break;
            }

            case PKT_TREMOR_REPORT: {
                if (payloadObj != null) {
                    ingestRemoteSensorReport(
                        "LANDSLIDE",
                        senderId,
                        payloadObj.optDouble("lat", 0.0),
                        payloadObj.optDouble("lng", 0.0),
                        payloadObj.optDouble("deltaG", 0.15),
                        payloadObj.optString("sectorId", ""),
                        payloadObj.optInt("activeNodes", 0),
                        payloadObj.optBoolean("simulated", false)
                    );
                }
                break;
            }

            case PKT_COLLAPSE_REPORT: {
                if (payloadObj != null) {
                    ingestRemoteSensorReport(
                        "COLLAPSE",
                        senderId,
                        payloadObj.optDouble("lat", 0.0),
                        payloadObj.optDouble("lng", 0.0),
                        payloadObj.optDouble("peakG", 4.5),
                        payloadObj.optString("sectorId", ""),
                        payloadObj.optInt("activeNodes", 0),
                        payloadObj.optBoolean("simulated", false)
                    );
                }
                break;
            }

            case PKT_QUORUM_ALERT: {
                if (payloadObj != null) {
                    handleIncomingQuorumAlert(payloadObj);
                }
                break;
            }

            case PKT_CACHE_DIGEST: {
                if (payloadObj != null) {
                    handleIncomingCacheDigest(fromTransport, senderId, payloadObj);
                }
                break;
            }

            case PKT_CACHE_DELTA: {
                if (payloadObj != null) {
                    handleIncomingCacheDelta(fromTransport, senderId, payloadObj);
                }
                break;
            }

            case PKT_SAFE: {
                if (!senderId.isEmpty()) {
                    activeSosIds.remove(senderId);
                    for (Map<String, SensorReportEntry> m : tremorReportsBySector.values()) {
                        m.remove(senderId);
                    }
                    for (Map<String, SensorReportEntry> m : collapseReportsBySector.values()) {
                        m.remove(senderId);
                    }
                    MeshRoute dr = routingTable.get(senderId);
                    if (dr != null) {
                        dr.status = "SAFE";
                    }
                    Log.i(TAG, "[QuorumEngine] PKT_SAFE received from " + senderId + " — cleared SOS/sensor report");
                }
                break;
            }

            case PKT_CACHE_CLEAR: {
                if (payloadObj != null) {
                    long remoteEpoch = payloadObj.optLong("clearEpoch", 0L);
                    if (remoteEpoch > dtnClearEpochMs) {
                        applyRemoteCacheClear(remoteEpoch);
                    }
                }
                break;
            }

            case PKT_CACHE_ACK: {
                if (payloadObj != null) {
                    handleIncomingCacheAck(payloadObj);
                }
                break;
            }

            case PKT_SILENT_WITNESS: {
                if (payloadObj != null) {
                    handleIncomingSilentWitness(senderId, payloadObj);
                }
                break;
            }

            default:
                break;
        }
    }

    private void sendMeshAck(String toPeerId, String ackedMsgId, String callId, String status) {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            String myNodeName = getLocalNodeName(appContext, myNodeId);
            JSONObject p = new JSONObject();
            p.put("ackedMsgId", ackedMsgId);
            p.put("callId", callId);
            p.put("status", status != null ? status : "RINGING");

            JSONObject env = new JSONObject();
            env.put("t", PKT_ACK);
            env.put("type", "ACK");
            env.put("m", "ack_" + System.currentTimeMillis() + "_" + idSuffix(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", myNodeName);
            env.put("d", toPeerId);
            env.put("ttl", CALL_TTL);
            env.put("p", p.toString());

            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, toPeerId);
        } catch (Exception ignored) {}
    }

    // ── Offline 1/3rd Sector Quorum Consensus Engine ─────────────────────────
    public static String deriveSectorId(double lat, double lng, String explicitSectorId) {
        if (explicitSectorId != null && !explicitSectorId.trim().isEmpty()) {
            return explicitSectorId.trim();
        }
        if (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001) return "LOCAL_SECTOR";
        double rLat = Math.round(lat * 100.0) / 100.0; // ~1.1km grid
        double rLng = Math.round(lng * 100.0) / 100.0;
        return String.format(Locale.US, "SEC_%.2f_%.2f", rLat, rLng);
    }

    public int countNearbyActiveNodes(double lat, double lng, double radiusM) {
        int count = 1; // self
        long now = System.currentTimeMillis();
        for (MeshRoute r : routingTable.values()) {
            if (r == null || (now - r.lastSeen > ROUTE_MAX_AGE_MS)) continue;
            boolean hasCoords = Math.abs(r.lat) > 0.001 || Math.abs(r.lng) > 0.001;
            boolean refCoords = Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001;
            if (!hasCoords || !refCoords || isWithinMeters(lat, lng, r.lat, r.lng, radiusM)) {
                count++;
            }
        }
        return Math.max(3, count);
    }

    public String reportLocalTremor(double deltaG, long durationMs, String sectorId, int activeNodesOverride, boolean simulate, boolean forceQuorum) {
        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (!hasLocalGps) {
            Log.w(TAG, "[QuorumEngine] Skipping local tremor broadcast without a real GPS fix.");
            return "NO_GPS";
        }
        double lat = localLat;
        double lng = localLng;
        String effSector = deriveSectorId(lat, lng, sectorId);
        int totalNodes = activeNodesOverride > 0 ? Math.max(3, activeNodesOverride) : countNearbyActiveNodes(lat, lng, 2500.0);
        // Auto-arm emergency cache when offline so node locations propagate automatically
        if (!hasValidatedInternet) {
            setZoneDisasterActive(true, "LOCAL_TREMOR");
        }

        // Broadcast TREMOR_REPORT (t=12) across mesh (TTL=16)
        try {
            JSONObject p = new JSONObject();
            p.put("lat", lat);
            p.put("lng", lng);
            p.put("deltaG", deltaG);
            p.put("durationMs", durationMs);
            p.put("sectorId", effSector);
            p.put("activeNodes", totalNodes);
            p.put("simulated", simulate);
            p.put("timestamp", System.currentTimeMillis());

            JSONObject env = new JSONObject();
            env.put("t", PKT_TREMOR_REPORT);
            env.put("type", "TREMOR_REPORT");
            env.put("m", "trm_" + System.currentTimeMillis() + "_" + idSuffix(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", CALL_TTL);
            env.put("p", p.toString());
            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
        } catch (Exception e) {
            Log.w(TAG, "Error broadcasting TREMOR_REPORT: " + e.getMessage());
        }

        if (forceQuorum) {
            int thr = Math.max(2, (int) Math.ceil(totalNodes / 3.0));
            broadcastQuorumAlert(
                "LANDSLIDE", lat, lng, 2500.0, effSector, thr, totalNodes, thr,
                "⛰️ LANDSLIDE CONFIRMED (1/3RD CONSENSUS)",
                "Sector " + effSector + ": " + thr + "/" + totalNodes + " devices detected sustained harmonic tremors — EVACUATE NOW!"
            );
            return "CONFIRMED";
        }
        return ingestRemoteSensorReport("LANDSLIDE", myNodeId, lat, lng, deltaG, effSector, totalNodes, simulate);
    }

    public String reportLocalCollapse(double peakG, long freeFallMs, String sectorId, int activeNodesOverride, boolean simulate, boolean forceQuorum) {
        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (!hasLocalGps) {
            Log.w(TAG, "[QuorumEngine] Skipping local collapse broadcast without a real GPS fix.");
            return "NO_GPS";
        }
        double lat = localLat;
        double lng = localLng;
        String effSector = deriveSectorId(lat, lng, sectorId);
        int totalNodes = activeNodesOverride > 0 ? Math.max(3, activeNodesOverride) : countNearbyActiveNodes(lat, lng, 1500.0);
        // Auto-arm emergency cache when offline so fallen node locations propagate automatically
        if (!hasValidatedInternet) {
            setZoneDisasterActive(true, "LOCAL_COLLAPSE");
        }

        // Broadcast COLLAPSE_REPORT (t=13) across mesh (TTL=24)
        try {
            JSONObject p = new JSONObject();
            p.put("lat", lat);
            p.put("lng", lng);
            p.put("peakG", peakG);
            p.put("freeFallMs", freeFallMs);
            p.put("sectorId", effSector);
            p.put("activeNodes", totalNodes);
            p.put("simulated", simulate);
            p.put("timestamp", System.currentTimeMillis());

            JSONObject env = new JSONObject();
            env.put("t", PKT_COLLAPSE_REPORT);
            env.put("type", "COLLAPSE_REPORT");
            env.put("m", "clp_" + System.currentTimeMillis() + "_" + idSuffix(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", 24);
            env.put("p", p.toString());
            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
        } catch (Exception e) {
            Log.w(TAG, "Error broadcasting COLLAPSE_REPORT: " + e.getMessage());
        }

        if (forceQuorum) {
            int thr = Math.max(3, (int) Math.ceil(totalNodes / 3.0));
            broadcastQuorumAlert(
                "COLLAPSE", lat, lng, 1500.0, effSector, thr, totalNodes, thr,
                "🏚️ BUILDING COLLAPSE CONFIRMED (" + thr + "+ PHONES)",
                "Sector " + effSector + ": " + thr + " devices dropped simultaneously (Peak " + String.format(Locale.US, "%.1fg", peakG) + ") — EVACUATE & CHECK NEARBY!"
            );
            return "CONFIRMED";
        }
        return ingestRemoteSensorReport("COLLAPSE", myNodeId, lat, lng, peakG, effSector, totalNodes, simulate);
    }

    private String ingestRemoteSensorReport(String alertType, String reporterId, double lat, double lng,
            double value, String sectorId, int reportedActiveNodes, boolean simulated) {
        if (reporterId == null || reporterId.isEmpty()) return "IGNORED";
        long now = System.currentTimeMillis();
        boolean isLandslide = "LANDSLIDE".equalsIgnoreCase(alertType);
        double radiusM = isLandslide ? 2500.0 : 1500.0;
        String effSector = deriveSectorId(lat, lng, sectorId);

        Map<String, Map<String, SensorReportEntry>> store = isLandslide ? tremorReportsBySector : collapseReportsBySector;
        long windowMs = isLandslide ? LANDSLIDE_WINDOW_MS : COLLAPSE_WINDOW_MS;
        pruneSensorReports(store, now, windowMs);

        Map<String, SensorReportEntry> sectorMap = store.computeIfAbsent(effSector, k -> new ConcurrentHashMap<>());
        SensorReportEntry e = new SensorReportEntry();
        e.reporterId = reporterId;
        e.lat = lat;
        e.lng = lng;
        e.value = value;
        e.timestamp = now;
        e.reportedActiveNodes = reportedActiveNodes;
        e.simulated = simulated;
        sectorMap.put(reporterId, e);

        int count = sectorMap.size();
        int maxReportedTotal = Math.max(count, reportedActiveNodes);
        int localCount = countNearbyActiveNodes(lat, lng, radiusM);
        int totalNodes = Math.max(3, Math.max(maxReportedTotal, localCount));
        int threshold = isLandslide
            ? Math.max(2, (int) Math.ceil(totalNodes / 3.0))
            : Math.max(3, (int) Math.ceil(totalNodes / 3.0));

        Log.i(TAG, "[QuorumEngine] " + alertType + " sector=" + effSector + " reports=" + count + "/" + totalNodes + " (threshold=" + threshold + ")");

        if (count >= threshold) {
            String key = alertType + "_" + effSector;
            Long last = lastQuorumTriggerByKey.get(key);
            if (last == null || now - last > QUORUM_COOLDOWN_MS) {
                lastQuorumTriggerByKey.put(key, now);
                String title = isLandslide
                    ? "⛰️ LANDSLIDE CONFIRMED (" + count + "/" + totalNodes + " NODES)"
                    : "🏚️ BUILDING COLLAPSE CONFIRMED (" + count + "+ PHONES)";
                String msg = isLandslide
                    ? "1/3rd sector quorum met in " + effSector + " — EVACUATE IMMEDIATELY!"
                    : count + " phones experienced free-fall impact in " + effSector + " — EVACUATE & HELP!";
                broadcastQuorumAlert(alertType, lat, lng, radiusM, effSector, count, totalNodes, threshold, title, msg);
                return "CONFIRMED";
            }
        }
        return "PENDING";
    }

    public void broadcastQuorumAlert(String alertType, double lat, double lng, double radiusM,
            String sectorId, int affectedCount, int totalNodes, int threshold, String title, String message) {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            JSONObject p = new JSONObject();
            p.put("alertType", alertType);
            p.put("lat", lat);
            p.put("lng", lng);
            p.put("radiusM", radiusM);
            p.put("sectorId", sectorId);
            p.put("affectedCount", affectedCount);
            p.put("totalNodes", totalNodes);
            p.put("quorumThreshold", threshold);
            p.put("title", title);
            p.put("message", message);
            p.put("timestamp", System.currentTimeMillis());

            JSONObject env = new JSONObject();
            env.put("t", PKT_QUORUM_ALERT);
            env.put("type", "QUORUM_ALERT");
            env.put("m", "qrm_" + alertType + "_" + sectorId + "_" + (System.currentTimeMillis() / 60_000L));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", SOS_CACHE_TTL); // 40-hop wide-area evacuation broadcast (covers full 500-node circle!)
            env.put("p", p.toString());

            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
            handleIncomingQuorumAlert(p);
        } catch (Exception e) {
            Log.w(TAG, "broadcastQuorumAlert error: " + e.getMessage());
        }
    }

    private void handleIncomingQuorumAlert(JSONObject p) {
        String alertType = p.optString("alertType", "LANDSLIDE").toUpperCase(Locale.US);
        double lat = p.optDouble("lat", 0.0);
        double lng = p.optDouble("lng", 0.0);
        double radiusM = p.optDouble("radiusM", "LANDSLIDE".equals(alertType) ? 2500.0 : 1500.0);
        String sectorId = p.optString("sectorId", "LOCAL_SECTOR");
        int affectedCount = p.optInt("affectedCount", 2);
        int totalNodes = p.optInt("totalNodes", 3);
        int threshold = p.optInt("quorumThreshold", 2);
        String title = p.optString("title", "🚨 " + alertType + " CONFIRMED");
        String message = p.optString("message", "Area-wide evacuation order triggered by sector consensus!");

        // Location scoping: skip ONLY if we have a real GPS fix AND alert has real GPS AND we're outside radius
        if (hasLocalGps && (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001)) {
            if (!isWithinMeters(localLat, localLng, lat, lng, radiusM)) {
                Log.i(TAG, "QUORUM_ALERT for sector " + sectorId + " outside our " + radiusM + "m radius — relaying only");
                return;
            }
        }

        String key = "ALERT_" + alertType + "_" + sectorId;
        long now = System.currentTimeMillis();
        Long silencedUntil = silencedAlertUntilByKey.get(key);
        Long silencedTypeUntil = silencedAlertUntilByKey.get("TYPE_" + alertType);
        if ((silencedUntil != null && now < silencedUntil) || (silencedTypeUntil != null && now < silencedTypeUntil)) {
            Log.i(TAG, "[QuorumEngine] Suppressing recently dismissed QUORUM_ALERT " + key);
            return;
        }
        Long last = lastQuorumTriggerByKey.get(key);
        if (last != null && now - last < QUORUM_COOLDOWN_MS) return;
        lastQuorumTriggerByKey.put(key, now);

        Bundle extras = new Bundle();
        extras.putString("title", title);
        extras.putString("message", message);
        extras.putString("emergency_type", alertType);
        extras.putString("sector_id", sectorId);
        extras.putBoolean("is_group_call", true);
        extras.putString("caller_name", alertType + " CONSENSUS ALERT");
        extras.putString("caller_id", "QUORUM_" + sectorId);

        NeerNetraMeshService.wakeScreenAndShowNotification(appContext, title, message, alertType, extras);

        // Lock 1 activation: confirmed sector quorum alert engages Disaster-Gated DTN cache when offline
        setZoneDisasterActive(true, "QUORUM_" + alertType);

        try {
            WritableMap map = Arguments.createMap();
            map.putString("alertType", alertType);
            map.putDouble("lat", lat);
            map.putDouble("lng", lng);
            map.putDouble("radiusM", radiusM);
            map.putString("sectorId", sectorId);
            map.putInt("affectedCount", affectedCount);
            map.putInt("totalNodes", totalNodes);
            map.putInt("quorumThreshold", threshold);
            map.putString("title", title);
            map.putString("message", message);
            emitEventMapToReactNative("onNativeQuorumAlert", map);
        } catch (Exception ignored) {}
    }

    public synchronized void silenceAlertAndCooldown(String alertType, String sectorId, long cooldownMs) {
        long safeMs = Math.max(60_000L, cooldownMs);
        long until = System.currentTimeMillis() + safeMs;
        String normType = (alertType != null && !alertType.trim().isEmpty())
                ? alertType.trim().toUpperCase(Locale.US)
                : "";
        String normSec = (sectorId != null && !sectorId.trim().isEmpty()) ? sectorId.trim() : "";
        if (!normType.isEmpty()) {
            silencedAlertUntilByKey.put("TYPE_" + normType, until);
            if (!normSec.isEmpty()) {
                silencedAlertUntilByKey.put("ALERT_" + normType + "_" + normSec, until);
            }
        } else {
            silencedAlertUntilByKey.put("TYPE_COLLAPSE", until);
            silencedAlertUntilByKey.put("TYPE_LANDSLIDE", until);
        }
        // Clear auto-armed disaster cache if armed strictly by this alert/siren (keep manual DTN tests untouched)
        if (!manualDisasterMode && zoneDisasterActive) {
            String r = disasterReason != null ? disasterReason.toUpperCase(Locale.US) : "";
            if (r.contains("COLLAPSE") || r.contains("TREMOR") || r.contains("LANDSLIDE") || r.contains("QUORUM") || r.contains("SIREN")) {
                zoneDisasterActive = false;
                disasterReason = "";
            }
        }
        if ("COLLAPSE".equals(normType) || normType.isEmpty()) {
            NeerNetraMeshService.extendCollapseCooldown(safeMs);
        }
        if ("LANDSLIDE".equals(normType) || normType.isEmpty()) {
            NeerNetraMeshService.extendLandslideCooldown(safeMs);
        }
        NeerNetraMeshService.silenceCurrentSiren(appContext, normSec);
        NeerNetraMeshService.stopEmergencyAlarm(appContext);
        NeerNetraMeshService.cancelAllVibrations(appContext);
        evaluateDtnState();
        Log.i(TAG, "[QuorumEngine] Silenced alert type=" + normType + " sector=" + normSec + " cooldown=" + (safeMs / 1000L) + "s");
    }

    public synchronized String getDisasterReason() {
        return this.disasterReason != null ? this.disasterReason : "";
    }

    public synchronized boolean isManualDisasterMode() {
        return this.manualDisasterMode;
    }

    // ── Disaster-Gated DTN Location Cache Engine (t=15/16/17/18, Serval Rhizome style) ─
    public synchronized void setInternetValidated(boolean validated) {
        boolean prev = this.hasValidatedInternet;
        this.hasValidatedInternet = validated;
        if (validated) {
            this.hasReachableNetwork = true;
        } else {
            refreshConnectivitySnapshot();
        }
        long now = System.currentTimeMillis();
        if (validated) {
            this.dtnNextUploadAllowedMs = 0L;
            this.consecutiveUploadFailures.set(0);
            if (!prev || this.cleanInternetSinceMs == 0L) {
                this.cleanInternetSinceMs = now;
            }
            Log.i(TAG, "[DTN] Network validated (online) — checking for dirty cached entries to upload as Gateway");
            evaluateDtnState();
            if (hasDirtyDtnEntries()) {
                flushDtnCacheNow();
            }
        } else {
            this.cleanInternetSinceMs = 0L;
            Log.i(TAG, "[DTN] Network lost (offline) — evaluating 2-lock disaster gate");
            evaluateDtnState();
            if (isZoneDisasterEffective()) {
                recordLocalDtnSnapshotInternal(false, disasterReason.isEmpty() ? "FLOOD_ZONE" : disasterReason, localGpsAcc, false);
                sendCacheDigest(null);
            }
        }
    }

    public synchronized void setZoneDisasterActive(boolean active, String reason) {
        long now = System.currentTimeMillis();
        if (active) {
            this.zoneDisasterActive = true;
            this.disasterLastSignalMs = now;
            if (reason != null && !reason.trim().isEmpty()) {
                this.disasterReason = reason.trim();
            } else if (this.disasterReason.isEmpty()) {
                this.disasterReason = "FLOOD_ZONE";
            }
            Log.i(TAG, "[DTN] Lock 1 Zone Disaster ACTIVE reason=" + this.disasterReason + " online=" + hasValidatedInternet);
            if (!hasValidatedInternet) {
                recordLocalDtnSnapshotInternal(false, this.disasterReason, localGpsAcc, false);
            }
        } else {
            this.zoneDisasterActive = false;
            if (!this.manualDisasterMode) {
                this.disasterReason = "";
            }
        }
        evaluateDtnState();
    }

    public synchronized void setDisasterCacheMode(boolean enabled, String reason) {
        this.manualDisasterMode = enabled;
        long now = System.currentTimeMillis();
        if (enabled) {
            this.manualDisasterStartedMs = now;
            this.disasterReason = (reason != null && !reason.trim().isEmpty()) ? reason.trim() : "MANUAL_DEMO";
            this.disasterLastSignalMs = now;
        } else {
            this.manualDisasterStartedMs = 0L;
            if (!zoneDisasterActive) {
                this.disasterReason = "";
            }
        }
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean("manual_disaster_cache_mode", enabled)
                .putLong("manual_disaster_started_ms", enabled ? now : 0L)
                .apply();
        } catch (Exception ignored) {}
        Log.i(TAG, "[DTN] Manual Disaster Cache Mode=" + enabled + " reason=" + this.disasterReason);
        if (enabled) {
            // Capture an immediate local snapshot so offline demos immediately show Cached: 1
            recordLocalDtnSnapshotInternal(false, this.disasterReason, localGpsAcc, true);
            evaluateDtnState();
            sendCacheDigest(null);
        } else {
            evaluateDtnState();
        }
    }

    public boolean isZoneDisasterEffective() {
        long now = System.currentTimeMillis();
        if (manualDisasterMode) {
            if (manualDisasterStartedMs > 0L && (now - manualDisasterStartedMs) > DTN_MANUAL_EXPIRE_MS) {
                manualDisasterMode = false;
                manualDisasterStartedMs = 0L;
                try {
                    appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                        .edit()
                        .putBoolean("manual_disaster_cache_mode", false)
                        .putLong("manual_disaster_started_ms", 0L)
                        .apply();
                } catch (Exception ignored) {}
                Log.i(TAG, "[DTN] Manual demo cache mode auto-expired after 15 min");
            } else {
                return true;
            }
        }
        if (!zoneDisasterActive) return false;
        if (now - disasterLastSignalMs > DTN_ZONE_DISASTER_EXPIRE_MS) {
            zoneDisasterActive = false;
            disasterReason = "";
            return false;
        }
        return true;
    }

    private boolean isNetworkUnavailableForDtn() {
        return !hasValidatedInternet || consecutiveUploadFailures.get() >= 2;
    }

    private boolean hasDirtyDtnEntries() {
        for (DtnCacheEntry e : dtnCache.values()) {
            if (e != null && !e.ack) return true;
        }
        return false;
    }

    private boolean hasDirtySosEntries() {
        for (DtnCacheEntry e : dtnCache.values()) {
            if (e != null && !e.ack && "SOS".equals(e.st)) return true;
        }
        return false;
    }

    private synchronized void evaluateDtnState() {
        long now = System.currentTimeMillis();
        boolean anyZone = isZoneDisasterEffective();
        boolean offline = isNetworkUnavailableForDtn();
        boolean hasDirty = hasDirtyDtnEntries();
        boolean hasSos = !activeSosIds.isEmpty() || hasDirtySosEntries();
        DtnState prev = dtnState;

        if (dtnUploadInFlight.get()) {
            dtnState = DtnState.UPLOADING_FLUSH;
        } else if (hasValidatedInternet && hasDirty && (anyZone || hasSos || manualDisasterMode)) {
            dtnState = DtnState.UPLOADING_FLUSH;
        } else if (offline && (anyZone || hasSos)) {
            dtnState = DtnState.ACTIVE_EMERGENCY_CACHE;
        } else if (manualDisasterMode && hasDirty) {
            dtnState = DtnState.ACTIVE_EMERGENCY_CACHE;
        } else if (hasValidatedInternet && !hasDirty && (prev == DtnState.UPLOADING_FLUSH || prev == DtnState.DRAINED_COOLDOWN || prev == DtnState.ACTIVE_EMERGENCY_CACHE)) {
            if (cleanInternetSinceMs == 0L) cleanInternetSinceMs = now;
            if (!anyZone && activeSosIds.isEmpty() && (now - cleanInternetSinceMs >= DTN_COOLDOWN_MS)) {
                dtnState = DtnState.NORMAL_OFF;
            } else {
                dtnState = DtnState.DRAINED_COOLDOWN;
            }
        } else if (!anyZone && !hasSos && !hasDirty) {
            dtnState = DtnState.NORMAL_OFF;
        }

        if (prev != dtnState) {
            Log.i(TAG, "[DTN] State transition " + prev + " -> " + dtnState
                    + " (zone=" + anyZone + ", manual=" + manualDisasterMode
                    + ", online=" + hasValidatedInternet + ", dirty=" + countDirtyEntries()
                    + ", cached=" + dtnCache.size() + ")");
            emitDtnCacheUpdated();
        }
    }

    private int countDirtyEntries() {
        int n = 0;
        for (DtnCacheEntry e : dtnCache.values()) {
            if (e != null && !e.ack) n++;
        }
        return n;
    }

    public synchronized boolean recordLocalDtnSnapshot(boolean isSos, String reason, double lat, double lng, double acc) {
        if (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001) {
            setLocalLocation(lat, lng, acc);
        }
        return recordLocalDtnSnapshotInternal(isSos, reason, acc, true);
    }

    private synchronized boolean recordLocalDtnSnapshotInternal(boolean isSos, String reason, double acc, boolean forceRecord) {
        // Strict 2-Lock Gate: never record non-SOS local GPS on a normal sunny day!
        if (!isSos && !forceRecord && !(isZoneDisasterEffective() && isNetworkUnavailableForDtn())) {
            return false;
        }
        // Battery < 15%: switch to SOS-only caching
        if (localBatteryPct < DTN_BATTERY_LOW_PCT && !isSos) {
            return false;
        }
        String myNodeId = getOrCreateLocalNodeId(appContext);
        String myName = getLocalNodeName(appContext, myNodeId);
        long nowSec = System.currentTimeMillis() / 1000L;

        DtnCacheEntry existing = dtnCache.get(myNodeId);
        // Stop continuous background snapshots: throttle offline non-SOS refresh to 3 min AND skip if phone hasn't moved >= 20m!
        if (!isSos && !forceRecord && existing != null) {
            if (nowSec - existing.ts < DTN_OFFLINE_REFRESH_SEC) {
                return false;
            }
            if (hasLocalGps && (Math.abs(existing.la) > 0.001 || Math.abs(existing.ln) > 0.001)
                    && isWithinMeters(existing.la, existing.ln, localLat, localLng, 20.0)) {
                return false;
            }
        }

        double useLat = hasLocalGps ? localLat : 0.0;
        double useLng = hasLocalGps ? localLng : 0.0;
        double useAcc = (Double.isNaN(acc) || acc <= 0) ? localGpsAcc : acc;
        boolean stale = false;
        if (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001) {
            if (tryRefreshOsLastKnownGps()) {
                useLat = localLat;
                useLng = localLng;
                useAcc = localGpsAcc;
            }
        }
        if (existing != null && (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001)
                && (Math.abs(existing.la) > 0.001 || Math.abs(existing.ln) > 0.001)) {
            useLat = existing.la;
            useLng = existing.ln;
            useAcc = existing.acc;
            stale = true;
        }
        if (existing != null && useAcc > 250.0 && existing.acc <= 250.0
                && (Math.abs(existing.la) > 0.001 || Math.abs(existing.ln) > 0.001)) {
            useLat = existing.la;
            useLng = existing.ln;
            useAcc = existing.acc;
            stale = true;
        }

        // Preserve sticky SOS state so background auto-cache refreshes never downgrade SOS -> SAFE!
        boolean isExplicitSafe = reason != null && reason.toUpperCase(Locale.US).contains("SAFE_CONFIRM");
        boolean preserveSos = !isSos && !isExplicitSafe && existing != null && "SOS".equalsIgnoreCase(existing.st);
        boolean finalIsSos = isSos || preserveSos;
        String finalReason = preserveSos
                ? (existing.sos != null && !existing.sos.isEmpty() ? existing.sos : "SOS_BEACON")
                : ((reason != null && !reason.isEmpty()) ? reason : (finalIsSos ? "SOS_BEACON" : disasterReason));

        localDtnSeq++;
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putInt("local_dtn_seq", localDtnSeq).apply();
        } catch (Exception ignored) {}

        DtnCacheEntry entry = new DtnCacheEntry();
        entry.id = myNodeId;
        entry.nm = myName;
        entry.la = useLat;
        entry.ln = useLng;
        entry.acc = useAcc;
        // Ensure explicit user/SOS snapshots created right after a clear sit strictly past the clear watermark
        long minTsAfterClear = dtnClearEpochMs > 0L ? (dtnClearEpochMs / 1000L) + 1L : 0L;
        entry.ts = Math.max(nowSec, minTsAfterClear);
        entry.seq = localDtnSeq;
        entry.st = finalIsSos ? "SOS" : "SAFE";
        entry.sos = finalReason;
        entry.bat = localBatteryPct;
        entry.hop = 0;
        entry.path = new ArrayList<>();
        entry.path.add(idSuffix(myNodeId));
        entry.ack = false;
        entry.isStaleGps = stale;

        // Zero-Trust signing: sign original (realLa, realLn) with hardware-backed AndroidKeyStore ECDSA P-256
        // For non-SOS entries with valid GPS, seal exact coords to Command Center key (relays only see ~500m grid).
        try {
            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            if (crypto.isReady()) {
                entry.pub = crypto.getPublicKeySpkiB64();
                entry.pow = crypto.getPowNonce();
                String canonical = NeerNetraCrypto.canonicalDtnMessage(
                    entry.id, crypto.getPubFingerprint10(), entry.seq, entry.ts,
                    entry.st, useLat, useLng, entry.bat, stale
                );
                entry.sig = crypto.signCanonical(canonical);
                entry.sigStatus = (entry.sig != null && !entry.sig.isEmpty()) ? "VERIFIED" : "LEGACY_UNSIGNED";
                if (!finalIsSos && (Math.abs(useLat) > 0.001 || Math.abs(useLng) > 0.001)) {
                    JSONObject sealed = crypto.encryptSealedLocation(useLat, useLng, useAcc, myName);
                    if (sealed != null) {
                        entry.epk = sealed.optString("epk", "");
                        entry.iv = sealed.optString("iv", "");
                        entry.ct = sealed.optString("ct", "");
                        entry.grid = sealed.optString("grid", "");
                        entry.la = 0.0;
                        entry.ln = 0.0;
                    }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "[Crypto] DTN sign/seal skipped: " + e.getMessage());
        }

        dtnCache.put(myNodeId, entry);
        if (finalIsSos) activeSosIds.add(myNodeId);
        enforceDtnEvictionLimit();
        persistDtnCacheAtomic();
        evaluateDtnState();
        emitDtnCacheUpdated();

        if (isSos || dtnState == DtnState.ACTIVE_EMERGENCY_CACHE) {
            sendCacheDigest(null);
        }
        if (hasValidatedInternet && hasDirtyDtnEntries()) {
            flushDtnCacheNow();
        }
        return true;
    }

    private void recordSosForDtn(String victimId, String victimName, JSONObject payloadObj) {
        if (victimId == null || victimId.isEmpty() || isRawMacAddress(victimId) || isTestOrSimulatedPeer(victimId, victimName)) return;
        long nowSec = System.currentTimeMillis() / 1000L;
        DtnCacheEntry entry = new DtnCacheEntry();
        entry.id = victimId;
        entry.nm = (victimName != null && !victimName.isEmpty()) ? victimName : ("Citizen [" + idSuffix(victimId) + "]");
        entry.la = payloadObj != null ? payloadObj.optDouble("lat", 0.0) : 0.0;
        entry.ln = payloadObj != null ? payloadObj.optDouble("lng", 0.0) : 0.0;
        entry.acc = payloadObj != null ? payloadObj.optDouble("acc", 25.0) : 25.0;
        entry.ts = nowSec;
        DtnCacheEntry prev = dtnCache.get(victimId);
        entry.seq = (prev != null ? prev.seq : 0) + 1;
        entry.st = "SOS";
        entry.sos = payloadObj != null ? payloadObj.optString("notes", "SOS_BEACON") : "SOS_BEACON";
        if (entry.sos.length() > 36) entry.sos = entry.sos.substring(0, 36);
        entry.bat = payloadObj != null ? payloadObj.optInt("battery", 80) : 80;
        entry.hop = 1;
        entry.path.add(idSuffix(victimId));
        entry.path.add(idSuffix(getOrCreateLocalNodeId(appContext)));
        entry.ack = false;

        activeSosIds.add(victimId);
        mergeDtnEntry(entry, victimId, true);
        if (hasValidatedInternet) {
            flushDtnCacheNow();
        } else {
            sendCacheDigest(null);
        }
    }

    private boolean isNeighborWithinRateLimit(String neighborId) {
        if (neighborId == null || neighborId.isEmpty()) return true;
        long now = System.currentTimeMillis();
        long[] state = neighborNewIdQuota.computeIfAbsent(neighborId, k -> new long[]{ now, 0L });
        synchronized (state) {
            if (now - state[0] > 60_000L) {
                state[0] = now;
                state[1] = 0L;
            }
            if (state[1] >= DTN_RATE_LIMIT_PER_NEIGHBOR) {
                return false;
            }
            state[1]++;
            return true;
        }
    }

    private synchronized boolean mergeDtnEntry(DtnCacheEntry inc, String fromPeerId, boolean isEmergencyContext) {
        if (inc == null || inc.id == null || inc.id.isEmpty()) return false;
        if (isRawMacAddress(inc.id) || isTestOrSimulatedPeer(inc.id, inc.nm)) return false;

        long nowSec = System.currentTimeMillis() / 1000L;
        // Reject entries captured before the most recent portal/mesh CACHE_CLEAR watermark
        if (dtnClearEpochMs > 0L && (inc.ts * 1000L) <= dtnClearEpochMs) return false;
        // Reject future (> +600s tolerance for Airplane-mode clock skew) or stale (> 24h) timestamps
        if (inc.ts > nowSec + 600L || inc.ts < nowSec - (DTN_MAX_AGE_MS / 1000L)) return false;
        // Reject invalid lat/lng
        if (Double.isNaN(inc.la) || Double.isNaN(inc.ln) || Math.abs(inc.la) > 90.0 || Math.abs(inc.ln) > 180.0) return false;

        // Zero-Trust Crypto Verification: ban abusive peers, verify ECDSA P-256 (or PoW+TOFU for sealed non-SOS envelopes)
        boolean incIsSealed = inc.ct != null && !inc.ct.isEmpty() && inc.epk != null && !inc.epk.isEmpty() && inc.iv != null && !inc.iv.isEmpty();
        try {
            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            if (crypto.isPeerBanned(fromPeerId) || crypto.isPeerBanned(inc.id)) {
                Log.w(TAG, "[Crypto] Dropped DTN entry from banned peer " + fromPeerId + " / " + inc.id);
                return false;
            }
            if (incIsSealed) {
                int sr = crypto.verifySealedHeader(inc.id, inc.pub, inc.sig, inc.pow);
                if (sr == -1) {
                    crypto.recordBadSignature(fromPeerId);
                    crypto.recordBadSignature(inc.id);
                    Log.w(TAG, "[Crypto] Rejected invalid sealed DTN header from " + inc.id);
                    return false;
                }
                inc.sigStatus = "SEALED";
            } else {
                int vr = crypto.verifyDtnEntry(inc.id, inc.pub, inc.sig, inc.pow, inc.seq, inc.ts, inc.st, inc.la, inc.ln, inc.bat, inc.isStaleGps);
                if (vr == -1) {
                    crypto.recordBadSignature(fromPeerId);
                    crypto.recordBadSignature(inc.id);
                    Log.w(TAG, "[Crypto] Rejected INVALID_SIG DTN entry from " + inc.id);
                    return false;
                }
                inc.sigStatus = (vr == 1) ? "VERIFIED" : "LEGACY_UNSIGNED";
            }
        } catch (Exception e) {
            Log.w(TAG, "[Crypto] verify skipped: " + e.getMessage());
        }

        boolean incIsSos = "SOS".equalsIgnoreCase(inc.st);
        String myNodeId = getOrCreateLocalNodeId(appContext);

        // Privacy gate: reject non-SOS bystander entries when no emergency context exists
        if (!incIsSos && !isEmergencyContext && !isZoneDisasterEffective() && !inc.id.equalsIgnoreCase(myNodeId)) {
            return false;
        }
        // Battery < 15%: accept only SOS entries
        if (localBatteryPct < DTN_BATTERY_LOW_PCT && !incIsSos) {
            return false;
        }

        DtnCacheEntry local = dtnCache.get(inc.id);
        if (local == null && !inc.id.equalsIgnoreCase(myNodeId)) {
            if (!isNeighborWithinRateLimit(fromPeerId)) {
                Log.w(TAG, "[DTN] Rate-limited new nodeId from neighbor " + fromPeerId);
                return false;
            }
        }

        // LWW-CRDT merge check
        if (local != null) {
            boolean newerSeq = inc.seq > local.seq;
            boolean sameSeqNewerTs = (inc.seq == local.seq && inc.ts > local.ts);
            boolean sosUpgrade = incIsSos && !"SOS".equals(local.st) && Math.abs(inc.ts - local.ts) <= 60L;
            if (!newerSeq && !sameSeqNewerTs && !sosUpgrade) {
                return false;
            }
        }

        // Never let a periodic non-SOS snapshot downgrade an existing active SOS entry
        boolean incExplicitSafe = inc.sos != null && inc.sos.toUpperCase(Locale.US).contains("SAFE_CONFIRM");
        if (local != null && "SOS".equalsIgnoreCase(local.st) && !incIsSos && !incExplicitSafe) {
            inc.st = "SOS";
            inc.sos = local.sos;
            incIsSos = true;
        }

        // Never overwrite valid non-zero GPS with 0,0 or degraded indoor jump (>250m)
        // Skip mixing plaintext local coords into sealed privacy-protected entries!
        if (!incIsSealed) {
            boolean incHasValidGps = (Math.abs(inc.la) > 0.001 || Math.abs(inc.ln) > 0.001);
            boolean localHasValidGps = local != null && (Math.abs(local.la) > 0.001 || Math.abs(local.ln) > 0.001);
            if (localHasValidGps && (!incHasValidGps || (inc.acc > 250.0 && local.acc <= 250.0))) {
                inc.la = local.la;
                inc.ln = local.ln;
                inc.acc = local.acc;
                inc.isStaleGps = true;
            }
        }

        // Preserve signed victim entry on PeerHealth for Gone-Silent witness claims
        if (!inc.id.equalsIgnoreCase(myNodeId) && inc.pub != null && !inc.pub.isEmpty() && inc.sig != null && !inc.sig.isEmpty()) {
            PeerHealth ph = peerHealthMap.get(inc.id);
            if (ph != null && (ph.lastSignedEntry == null || inc.seq >= ph.lastSignedEntry.seq)) {
                ph.lastSignedEntry = inc;
            }
        }

        // Relay metadata: never alter ts/la/ln — only increment hop & append own 4-char suffix
        String mySuffix = idSuffix(myNodeId);
        if (!inc.id.equalsIgnoreCase(myNodeId)) {
            inc.hop = Math.min(MAX_HOP_COUNT, inc.hop + 1);
            if (inc.path == null) inc.path = new ArrayList<>();
            if (inc.path.isEmpty()) inc.path.add(idSuffix(inc.id));
            if (!mySuffix.equalsIgnoreCase(inc.path.get(inc.path.size() - 1)) && inc.path.size() < MAX_HOP_COUNT + 2) {
                inc.path.add(mySuffix);
            }
        }

        dtnCache.put(inc.id, inc);
        if (incIsSos && !inc.ack) activeSosIds.add(inc.id);
        enforceDtnEvictionLimit();
        persistDtnCacheAtomic();
        return true;
    }

    private void enforceDtnEvictionLimit() {
        while (dtnCache.size() > DTN_MAX_NODES) {
            DtnCacheEntry victim = null;
            for (DtnCacheEntry cand : dtnCache.values()) {
                if (victim == null) { victim = cand; continue; }
                boolean candSos = "SOS".equals(cand.st);
                boolean vicSos = "SOS".equals(victim.st);
                // Always prefer evicting SAFE before SOS, and acked before unacked, then oldest ts
                if (!candSos && vicSos) {
                    victim = cand;
                } else if (candSos == vicSos) {
                    if (cand.ack && !victim.ack) {
                        victim = cand;
                    } else if (cand.ack == victim.ack && cand.ts < victim.ts) {
                        victim = cand;
                    }
                }
            }
            if (victim == null) break;
            dtnCache.remove(victim.id);
        }
    }

    private void pruneDtnCache() {
        long cutoffSec = (System.currentTimeMillis() - DTN_MAX_AGE_MS) / 1000L;
        boolean changed = false;
        Iterator<Map.Entry<String, DtnCacheEntry>> it = dtnCache.entrySet().iterator();
        while (it.hasNext()) {
            DtnCacheEntry e = it.next().getValue();
            if (e == null || e.ts < cutoffSec) {
                it.remove();
                changed = true;
            }
        }
        if (changed) persistDtnCacheAtomic();
    }

    private JSONObject computeDtnDigestObj() {
        long maxTs = 0L;
        int dirtySos = 0;
        List<String> keys = new ArrayList<>();
        @SuppressWarnings("unchecked")
        List<String>[] bucketKeys = new ArrayList[DTN_BUCKET_COUNT];
        for (int b = 0; b < DTN_BUCKET_COUNT; b++) bucketKeys[b] = new ArrayList<>();

        for (DtnCacheEntry e : dtnCache.values()) {
            if (e == null) continue;
            if (e.ts > maxTs) maxTs = e.ts;
            if (!e.ack && "SOS".equals(e.st)) dirtySos++;
            String token = e.id + ":" + e.seq + ":" + (e.ack ? 1 : 0);
            keys.add(token);
            bucketKeys[fnv1aBucket(e.id, DTN_BUCKET_COUNT)].add(token);
        }
        Collections.sort(keys);
        String hash8 = shortSha256Hex(String.join("|", keys), 8);
        lastLocalDigestHash = hash8;

        JSONArray bucketsArr = new JSONArray();
        for (int b = 0; b < DTN_BUCKET_COUNT; b++) {
            Collections.sort(bucketKeys[b]);
            bucketsArr.put(bucketKeys[b].isEmpty() ? "0000" : shortSha256Hex(String.join("|", bucketKeys[b]), 4));
        }

        JSONObject p = new JSONObject();
        try {
            p.put("maxTs", maxTs);
            p.put("count", dtnCache.size());
            p.put("dirty", countDirtyEntries());
            p.put("dirtySos", dirtySos);
            p.put("clr", dtnClearEpochMs);
            p.put("hash8", hash8);
            p.put("b", bucketsArr); // 8-bucket Merkle-style summary (cuts re-sync up to 87.5% for 500-node circles!)
            if (!disasterReason.isEmpty() && countDirtyEntries() > 0) p.put("reason", disasterReason);
        } catch (Exception ignored) {}
        return p;
    }

    private static String shortSha256Hex(String input, int hexChars) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] dig = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            int bytes = Math.max(1, (hexChars + 1) / 2);
            for (int i = 0; i < bytes && i < dig.length; i++) {
                sb.append(String.format(Locale.US, "%02x", dig[i] & 0xFF));
            }
            return sb.substring(0, Math.min(hexChars, sb.length()));
        } catch (Exception ignored) {
            return "00000000".substring(0, Math.min(hexChars, 8));
        }
    }

    private boolean tryRefreshOsLastKnownGps() {
        try {
            LocationManager lm = (LocationManager) appContext.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return false;
            String[] providers = new String[]{
                LocationManager.GPS_PROVIDER,
                LocationManager.NETWORK_PROVIDER,
                LocationManager.PASSIVE_PROVIDER
            };
            Location best = null;
            for (String p : providers) {
                try {
                    Location loc = lm.getLastKnownLocation(p);
                    if (loc == null) continue;
                    if (Math.abs(loc.getLatitude()) < 0.001 && Math.abs(loc.getLongitude()) < 0.001) continue;
                    if (best == null || loc.getTime() > best.getTime()) {
                        best = loc;
                    }
                } catch (SecurityException ignored) {}
            }
            if (best != null) {
                this.localLat = best.getLatitude();
                this.localLng = best.getLongitude();
                this.localGpsAcc = best.hasAccuracy() ? best.getAccuracy() : 35.0;
                this.hasLocalGps = true;
                return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    public synchronized WritableMap simulateFloodCache(boolean includeSos) {
        String myNodeId = getOrCreateLocalNodeId(appContext);
        long nowMs = System.currentTimeMillis();
        this.manualDisasterMode = true;
        this.manualDisasterStartedMs = nowMs;
        this.disasterReason = includeSos ? "SIM_FLOOD_SOS" : "SIM_FLOOD_DEMO";
        this.disasterLastSignalMs = nowMs;
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean("manual_disaster_cache_mode", true)
                .putLong("manual_disaster_started_ms", nowMs)
                .apply();
        } catch (Exception ignored) {}

        // Use real GPS (or OS last-known fix) — NEVER invent fake Mathura coordinates!
        if (!hasLocalGps || (Math.abs(localLat) < 0.001 && Math.abs(localLng) < 0.001)) {
            tryRefreshOsLastKnownGps();
        }
        double useLat = localLat;
        double useLng = localLng;
        double useAcc = localGpsAcc;
        boolean usedFallbackGps = !hasLocalGps || (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001);
        if (usedFallbackGps) {
            Log.w(TAG, "[DTN] No real GPS fix on this phone yet; caching entry as stale/no-fix instead of fake Mathura coords");
        }

        // Force a fresh local snapshot (bumping seq+1 so it propagates & uploads even after prior ACK)
        recordLocalDtnSnapshotInternal(includeSos, includeSos ? "SIM_FLOOD_SOS" : "SIM_FLOOD_DEMO", useAcc, true);
        DtnCacheEntry mine = dtnCache.get(myNodeId);
        if (mine != null && usedFallbackGps) {
            mine.isStaleGps = true;
            persistDtnCacheAtomic();
        }
        refreshConnectivitySnapshot();
        evaluateDtnState();
        // Reset Trickle immediately so nearby phones pull the simulated flood cache within <1s!
        dtnTrickleIntervalMs = TRICKLE_IMIN_MS;
        dtnTrickleMatchCount.set(0);
        sendCacheDigest(null);
        emitDtnCacheUpdated();
        Log.i(TAG, "[DTN] Simulated flood cache snapshot seq=" + localDtnSeq + " sos=" + includeSos + " lat=" + useLat + " lng=" + useLng + " fallbackGps=" + usedFallbackGps);
        return getDtnCacheStatusMap();
    }

    public synchronized WritableMap clearDtnCache() {
        long nowMs = System.currentTimeMillis();
        dtnClearEpochMs = Math.max(dtnClearEpochMs + 1L, nowMs);
        resetLocalDtnStateLocked(dtnClearEpochMs);
        broadcastCacheClear(dtnClearEpochMs);
        // When online, also clear the cloud portal so cleared entries never bounce back!
        if (hasReachableNetworkForUpload()) {
            dtnUploadExecutor.execute(() -> {
                String base = (lastWorkingGatewayUrl != null && !lastWorkingGatewayUrl.isEmpty())
                        ? lastWorkingGatewayUrl
                        : "https://data-sih-three.vercel.app";
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(base + "/api/mesh/sync-cache");
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("DELETE");
                    conn.setConnectTimeout(3000);
                    conn.setReadTimeout(4000);
                    int code = conn.getResponseCode();
                    Log.i(TAG, "[DTN] Propagated portal DELETE /api/mesh/sync-cache -> HTTP " + code);
                } catch (Exception e) {
                    Log.w(TAG, "[DTN] Portal DELETE failed: " + e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }
        Log.i(TAG, "[DTN] Cleared local DTN cache & broadcast CACHE_CLEAR epoch=" + dtnClearEpochMs);
        return getDtnCacheStatusMap();
    }

    private synchronized void applyRemoteCacheClear(long remoteEpochMs) {
        if (remoteEpochMs <= dtnClearEpochMs) return;
        dtnClearEpochMs = remoteEpochMs;
        resetLocalDtnStateLocked(remoteEpochMs);
        Log.i(TAG, "[DTN] Applied remote CACHE_CLEAR epoch=" + remoteEpochMs + " (cache wiped & disarmed)");
    }

    private void resetLocalDtnStateLocked(long epochMs) {
        dtnCache.clear();
        activeSosIds.clear();
        neighborNewIdQuota.clear();
        lastDigestReplyByPeer.clear();
        manualDisasterMode = false;
        manualDisasterStartedMs = 0L;
        zoneDisasterActive = false;
        disasterReason = "";
        disasterLastSignalMs = 0L;
        lastDtnUploadAtMs = 0L;
        lastDtnUploadedCount = 0;
        lastDtnUploadError = "";
        lastGatewayId = "";
        consecutiveUploadFailures.set(0);
        dtnNextUploadAllowedMs = 0L;
        dtnTrickleIntervalMs = TRICKLE_IMIN_MS;
        dtnTrickleMatchCount.set(0);
        try {
            appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean("manual_disaster_cache_mode", false)
                .putLong("manual_disaster_started_ms", 0L)
                .putLong("dtn_clear_epoch_ms", epochMs)
                .apply();
        } catch (Exception ignored) {}
        persistDtnCacheAtomic();
        evaluateDtnState();
        emitDtnCacheUpdated();
    }

    private void broadcastCacheClear(long epochMs) {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            JSONObject p = new JSONObject();
            p.put("clearEpoch", epochMs);
            JSONObject env = new JSONObject();
            env.put("t", PKT_CACHE_CLEAR);
            env.put("type", "CACHE_CLEAR");
            env.put("m", "ccl_" + epochMs + "_" + rollingDtnMsgSeq.incrementAndGet() + "_" + pathToken(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", 24);
            env.put("p", p.toString());
            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
        } catch (Exception e) {
            Log.w(TAG, "[DTN] broadcastCacheClear error: " + e.getMessage());
        }
    }

    private byte[] buildCacheDigestBytes() {
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            JSONObject env = new JSONObject();
            env.put("t", PKT_CACHE_DIGEST);
            env.put("type", "CACHE_DIGEST");
            env.put("m", "cdg_" + System.currentTimeMillis() + "_" + rollingDtnMsgSeq.incrementAndGet() + "_" + pathToken(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", 1);
            env.put("p", computeDtnDigestObj().toString());
            return env.toString().getBytes(StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }

    private void sendCacheDigest(String preferredTargetId) {
        long now = System.currentTimeMillis();
        if (preferredTargetId == null && now - lastDigestSentMs < 3000L) return;
        lastDigestSentMs = now;
        byte[] bytes = buildCacheDigestBytes();
        if (bytes != null) {
            sendBytesToAllTransports(bytes, null, preferredTargetId);
        }
    }

    private void handleIncomingCacheDigest(String fromTransport, String senderId, JSONObject peerDigest) {
        if (peerDigest == null) return;
        // Synchronize clear epoch FIRST so cleared caches stay cleared across the entire mesh!
        long peerClr = peerDigest.optLong("clr", 0L);
        if (peerClr > dtnClearEpochMs) {
            applyRemoteCacheClear(peerClr);
        }
        int peerCount = peerDigest.optInt("count", 0);
        long peerMaxTs = peerDigest.optLong("maxTs", 0L);
        if (dtnClearEpochMs > peerClr && peerCount > 0 && (peerMaxTs * 1000L) <= dtnClearEpochMs) {
            // Peer still holds deleted pre-clear data — tell it to wipe!
            broadcastCacheClear(dtnClearEpochMs);
            return;
        }

        JSONObject local = computeDtnDigestObj();
        String peerHash = peerDigest.optString("hash8", "");
        String localHash = local.optString("hash8", "");
        int localCount = local.optInt("count", 0);
        int peerDirty = peerDigest.optInt("dirty", peerDigest.optInt("dirtySos", 0));
        int peerDirtySos = peerDigest.optInt("dirtySos", 0);
        int localDirtySos = local.optInt("dirtySos", 0);

        if (!peerHash.isEmpty() && peerHash.equals(localHash)) {
            // Consistent state with neighbor — increment RFC 6206 Trickle redundancy counter!
            dtnTrickleMatchCount.incrementAndGet();
            return;
        }
        // Inconsistency detected — reset Trickle interval immediately so demos & 500-node circles converge fast!
        dtnTrickleIntervalMs = localBatteryPct < DTN_BATTERY_LOW_PCT ? 60_000L : TRICKLE_IMIN_MS;
        dtnTrickleMatchCount.set(0);

        // ONLY auto-join emergency cache tree if neighbor holds TRULY UNSYNCED emergency entries newer than clear epoch!
        String peerReason = peerDigest.optString("reason", "").trim();
        if (peerDirty > 0 && peerCount > 0 && (peerMaxTs * 1000L) > dtnClearEpochMs
                && !peerReason.isEmpty() && !"NORMAL".equalsIgnoreCase(peerReason) && !hasValidatedInternet) {
            setZoneDisasterActive(true, peerReason);
        }

        // Only pull entries newer than our clear epoch!
        long localMaxTs = local.optLong("maxTs", 0L);
        boolean peerHasFreshData = (peerMaxTs * 1000L) > dtnClearEpochMs;
        if (peerCount > 0 && peerHasFreshData && (localCount == 0 || peerCount > localCount || peerDirtySos > localDirtySos || peerMaxTs > localMaxTs)) {
            String peerKey = (senderId != null && !senderId.isEmpty()) ? senderId : (fromTransport != null ? fromTransport : "unknown");
            long now = System.currentTimeMillis();
            Long lastReply = lastDigestReplyByPeer.get(peerKey);
            if (lastReply == null || now - lastReply >= 4_000L) {
                lastDigestReplyByPeer.put(peerKey, now);
                byte[] replyDigest = buildCacheDigestBytes();
                if (replyDigest != null) {
                    boolean sentDirect = (fromTransport != null && !fromTransport.startsWith("wifi:") && sendBytesToSingleBleMac(fromTransport, replyDigest));
                    if (!sentDirect) {
                        sendBytesToAllTransports(replyDigest, null, senderId);
                    }
                    Log.i(TAG, "[DTN] Sent reply CACHE_DIGEST (local=" + localCount + ") to pull " + peerCount + " entries from " + peerKey);
                }
            }
        }

        if (localCount == 0) return;

        // 8-Bucket diff: send ONLY entries from differing buckets (+ always un-ACKed SOS!)
        JSONArray localBuckets = local.optJSONArray("b");
        JSONArray peerBuckets = peerDigest.optJSONArray("b");
        boolean[] diffBucket = new boolean[DTN_BUCKET_COUNT];
        boolean hasBucketCompare = (localBuckets != null && peerBuckets != null
                && localBuckets.length() == DTN_BUCKET_COUNT && peerBuckets.length() == DTN_BUCKET_COUNT);
        if (hasBucketCompare) {
            for (int b = 0; b < DTN_BUCKET_COUNT; b++) {
                diffBucket[b] = !localBuckets.optString(b, "").equals(peerBuckets.optString(b, ""));
            }
        } else {
            Arrays.fill(diffBucket, true);
        }

        List<DtnCacheEntry> candidates = new ArrayList<>();
        for (DtnCacheEntry e : dtnCache.values()) {
            if (e == null) continue;
            int bIdx = fnv1aBucket(e.id, DTN_BUCKET_COUNT);
            if (diffBucket[bIdx] || (!e.ack && "SOS".equals(e.st))) {
                candidates.add(e);
            }
        }
        if (candidates.isEmpty()) return;

        candidates.sort((a, b) -> {
            int as = "SOS".equals(a.st) ? 0 : 1;
            int bs = "SOS".equals(b.st) ? 0 : 1;
            if (as != bs) return Integer.compare(as, bs);
            int ad = a.ack ? 1 : 0;
            int bd = b.ack ? 1 : 0;
            if (ad != bd) return Integer.compare(ad, bd);
            return Long.compare(b.ts, a.ts);
        });

        String myNodeId = getOrCreateLocalNodeId(appContext);
        String reason = !disasterReason.isEmpty() ? disasterReason : peerDigest.optString("reason", "FLOOD_ZONE");
        for (int i = 0; i < candidates.size(); i += DTN_DELTA_BATCH_SIZE) {
            int end = Math.min(candidates.size(), i + DTN_DELTA_BATCH_SIZE);
            JSONArray arr = new JSONArray();
            for (int j = i; j < end; j++) {
                arr.put(candidates.get(j).toJson());
            }
            try {
                JSONObject p = new JSONObject();
                p.put("reason", reason);
                p.put("entries", arr);
                String rawP = p.toString();
                String gzP = rawP.length() > 256 ? gzipCompressToBase64(rawP) : null;

                JSONObject env = new JSONObject();
                env.put("t", PKT_CACHE_DELTA);
                env.put("type", "CACHE_DELTA");
                env.put("m", "cdl_" + System.currentTimeMillis() + "_" + rollingDtnMsgSeq.incrementAndGet() + "_" + i + "_" + pathToken(myNodeId));
                env.put("s", myNodeId);
                env.put("sn", getLocalNodeName(appContext, myNodeId));
                env.put("d", senderId != null && !senderId.isEmpty() ? senderId : "BROADCAST");
                env.put("ttl", 1); // hop-by-hop tree sync; next hop merges, compresses & re-digests!
                if (gzP != null && gzP.length() < rawP.length()) {
                    env.put("z", 1);
                    env.put("p", gzP);
                } else {
                    env.put("p", rawP);
                }

                byte[] deltaBytes = env.toString().getBytes(StandardCharsets.UTF_8);
                if (fromTransport != null && !fromTransport.startsWith("wifi:") && sendBytesToSingleBleMac(fromTransport, deltaBytes)) {
                    continue;
                }
                sendBytesToAllTransports(deltaBytes, null, senderId);
            } catch (Exception ignored) {}
        }
    }

    private void handleIncomingCacheDelta(String fromTransport, String senderId, JSONObject payloadObj) {
        JSONArray entries = payloadObj.optJSONArray("entries");
        if (entries == null || entries.length() == 0) return;
        String reason = payloadObj.optString("reason", "");
        boolean hasEmergencyReason = !reason.isEmpty();

        int merged = 0;
        for (int i = 0; i < entries.length(); i++) {
            DtnCacheEntry inc = DtnCacheEntry.fromJson(entries.optJSONObject(i));
            if (inc == null) continue;
            if (mergeDtnEntry(inc, senderId, hasEmergencyReason)) {
                merged++;
            }
        }
        if (merged > 0) {
            // Reset Trickle timer so updated wave propagates rapidly across the 4-phone demo & 500-person circle!
            dtnTrickleIntervalMs = localBatteryPct < DTN_BATTERY_LOW_PCT ? 60_000L : TRICKLE_IMIN_MS;
            dtnTrickleMatchCount.set(0);
            refreshConnectivitySnapshot();
            Log.i(TAG, "[DTN] Merged " + merged + " cached location entries from " + senderId + " (total=" + dtnCache.size() + ", online=" + hasValidatedInternet + ", reachable=" + hasReachableNetworkForUpload() + ")");
            evaluateDtnState();
            emitDtnCacheUpdated();
            if (hasReachableNetworkForUpload() && hasDirtyDtnEntries()) {
                // Gateway node! Upload immediately for SOS or small demos (<=20 entries); add 0-3s jitter only for massive 500-node crowds!
                if (hasDirtySosEntries() || dtnCache.size() <= 20) {
                    flushDtnCacheNow();
                } else {
                    int jitterMs = SECURE_RANDOM.nextInt(3000);
                    mainHandler.postDelayed(this::flushDtnCacheNow, jitterMs);
                }
            } else {
                // Propagate tree-style to next 50m ring!
                sendCacheDigest(null);
            }
        }
    }

    private void handleIncomingCacheAck(JSONObject payloadObj) {
        JSONArray synced = payloadObj.optJSONArray("synced");
        if (synced == null || synced.length() == 0) return;
        int updated = 0;
        for (int i = 0; i < synced.length(); i++) {
            JSONObject s = synced.optJSONObject(i);
            if (s == null) continue;
            String id = s.optString("id", "").trim();
            int ackedSeq = s.optInt("seq", 0);
            DtnCacheEntry e = dtnCache.get(id);
            if (e != null && !e.ack && e.seq <= ackedSeq) {
                e.ack = true;
                updated++;
                if ("SOS".equals(e.st)) {
                    activeSosIds.remove(id);
                }
            }
        }
        if (updated > 0) {
            String gwId = payloadObj.optString("gwId", "");
            lastGatewayId = gwId;
            lastDtnUploadAtMs = payloadObj.optLong("syncedAt", System.currentTimeMillis());
            if (lastDtnUploadAtMs < 10_000_000_000L) lastDtnUploadAtMs *= 1000L;
            persistDtnCacheAtomic();
            Log.i(TAG, "[DTN] Marked " + updated + " cached entries SYNCED via Gateway " + gwId);
            evaluateDtnState();
            emitDtnCacheUpdated();
        }
    }

    public void flushDtnCacheNow() {
        refreshConnectivitySnapshot();
        flushSilentClaimsNow();
        if (dtnUploadInFlight.getAndSet(true)) return;
        evaluateDtnState();
        dtnUploadExecutor.execute(() -> {
            try {
                List<DtnCacheEntry> dirty = new ArrayList<>();
                for (DtnCacheEntry e : dtnCache.values()) {
                    if (e != null && !e.ack) dirty.add(e);
                }
                if (dirty.isEmpty()) {
                    dtnUploadInFlight.set(false);
                    evaluateDtnState();
                    return;
                }
                // Upload SOS entries FIRST in case gateway only has 4G for 5 seconds!
                dirty.sort((a, b) -> {
                    int as = "SOS".equals(a.st) ? 0 : 1;
                    int bs = "SOS".equals(b.st) ? 0 : 1;
                    if (as != bs) return Integer.compare(as, bs);
                    return Long.compare(b.ts, a.ts);
                });

                String myNodeId = getOrCreateLocalNodeId(appContext);
                String myName = getLocalNodeName(appContext, myNodeId);
                long nowMs = System.currentTimeMillis();
                String batchId = "dtn_" + idSuffix(myNodeId) + "_" + nowMs;

                JSONArray arr = new JSONArray();
                for (DtnCacheEntry e : dirty) arr.put(e.toJson());

                JSONObject body = new JSONObject();
                body.put("gateway_device_id", myNodeId);
                body.put("gateway_name", myName);
                body.put("uploaded_at", nowMs);
                body.put("batch_id", batchId);
                body.put("entries", arr);
                String payloadStr = body.toString();

                List<String> bases = new ArrayList<>();
                if (lastWorkingGatewayUrl != null && !lastWorkingGatewayUrl.isEmpty()) {
                    bases.add(lastWorkingGatewayUrl);
                }
                if (backendGatewayUrl != null && !backendGatewayUrl.isEmpty()) {
                    String norm = backendGatewayUrl.replaceAll("/+$", "");
                    if (!bases.contains(norm)) bases.add(norm);
                }
                String[] defaults = new String[]{
                    "https://data-sih-three.vercel.app",
                    "http://192.168.31.205:3000",
                    "http://127.0.0.1:3000"
                };
                for (String d : defaults) {
                    if (!bases.contains(d)) bases.add(d);
                }

                boolean uploaded = false;
                String lastErr = "All endpoints unreachable";
                for (String base : bases) {
                    boolean isLan = base.startsWith("http://192.168.") || base.startsWith("http://127.") || base.startsWith("http://10.");
                    HttpURLConnection conn = null;
                    try {
                        URL url = new URL(base + "/api/mesh/sync-cache");
                        conn = (HttpURLConnection) url.openConnection();
                        conn.setRequestMethod("POST");
                        conn.setConnectTimeout(isLan ? 1200 : 3500);
                        conn.setReadTimeout(isLan ? 2500 : 5000);
                        conn.setDoOutput(true);
                        conn.setRequestProperty("Content-Type", "application/json");
                        try (OutputStream os = conn.getOutputStream()) {
                            os.write(payloadStr.getBytes(StandardCharsets.UTF_8));
                            os.flush();
                        }
                        int code = conn.getResponseCode();
                        if (code >= 200 && code < 300) {
                            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                            StringBuilder sb = new StringBuilder();
                            String line;
                            while ((line = br.readLine()) != null) sb.append(line);
                            br.close();
                            JSONObject resp = new JSONObject(sb.toString());
                            long serverClearEpoch = resp.optLong("clear_epoch_ms", 0L);
                            if (serverClearEpoch > dtnClearEpochMs) {
                                applyRemoteCacheClear(serverClearEpoch);
                                broadcastCacheClear(serverClearEpoch);
                                lastWorkingGatewayUrl = base;
                                uploaded = true;
                                Log.i(TAG, "[DTN Gateway] Portal clear_epoch_ms=" + serverClearEpoch + " — wiped local cache & flooded CACHE_CLEAR!");
                                break;
                            }
                            JSONArray acks = resp.optJSONArray("accepted_acks");
                            JSONArray broadcastAcks = new JSONArray();
                            int syncedCount = 0;
                            if (acks != null) {
                                for (int i = 0; i < acks.length(); i++) {
                                    JSONObject a = acks.optJSONObject(i);
                                    if (a == null) continue;
                                    String aid = a.optString("id", "");
                                    int aseq = a.optInt("seq", 0);
                                    DtnCacheEntry local = dtnCache.get(aid);
                                    if (local != null && local.seq <= aseq) {
                                        local.ack = true;
                                        if ("SOS".equals(local.st)) activeSosIds.remove(aid);
                                        syncedCount++;
                                    }
                                    broadcastAcks.put(a);
                                }
                            }
                            consecutiveUploadFailures.set(0);
                            dtnNextUploadAllowedMs = 0L;
                            cleanInternetSinceMs = nowMs;
                            lastDtnUploadAtMs = nowMs;
                            lastDtnUploadedCount = syncedCount;
                            lastDtnUploadError = "";
                            lastGatewayId = myNodeId;
                            lastWorkingGatewayUrl = base;
                            persistDtnCacheAtomic();
                            uploaded = true;
                            Log.i(TAG, "[DTN Gateway] Uploaded " + syncedCount + " offline citizen locations to " + base);

                            // Broadcast CACHE_ACK (t=17, TTL=40) back into the mesh so offline phones show Govt Portal ✓!
                            if (broadcastAcks.length() > 0) {
                                broadcastCacheAck(broadcastAcks, myNodeId, nowMs);
                            }
                            break;
                        } else {
                            lastErr = "HTTP " + code + " from " + base;
                        }
                    } catch (Exception ex) {
                        lastErr = ex.getMessage() != null ? ex.getMessage() : "Connection failed";
                    } finally {
                        if (conn != null) conn.disconnect();
                    }
                }

                if (!uploaded) {
                    int fails = consecutiveUploadFailures.incrementAndGet();
                    long backoffMs = Math.min(60_000L, 5_000L * (1L << Math.min(4, fails - 1)));
                    dtnNextUploadAllowedMs = System.currentTimeMillis() + backoffMs;
                    lastDtnUploadError = lastErr;
                    Log.w(TAG, "[DTN Gateway] Upload failed (" + fails + "x, backoff " + (backoffMs / 1000) + "s): " + lastErr);
                }
            } catch (Exception e) {
                consecutiveUploadFailures.incrementAndGet();
                lastDtnUploadError = e.getMessage() != null ? e.getMessage() : "Upload error";
            } finally {
                dtnUploadInFlight.set(false);
                evaluateDtnState();
                emitDtnCacheUpdated();
            }
        });
    }

    private void broadcastCacheAck(JSONArray syncedAcks, String gwId, long syncedAtMs) {
        if (syncedAcks == null || syncedAcks.length() == 0) return;
        // Chunk into batches of 40 ACKs + GZIP compress (>256B) so 500-1000 node crowds never overflow a single packet!
        final int ACK_BATCH = 40;
        for (int i = 0; i < syncedAcks.length(); i += ACK_BATCH) {
            try {
                int end = Math.min(syncedAcks.length(), i + ACK_BATCH);
                JSONArray chunk = new JSONArray();
                for (int j = i; j < end; j++) {
                    chunk.put(syncedAcks.optJSONObject(j));
                }
                JSONObject p = new JSONObject();
                p.put("synced", chunk);
                p.put("gwId", gwId);
                p.put("syncedAt", syncedAtMs);
                String rawP = p.toString();
                String gzP = rawP.length() > 256 ? gzipCompressToBase64(rawP) : null;

                JSONObject env = new JSONObject();
                env.put("t", PKT_CACHE_ACK);
                env.put("type", "CACHE_ACK");
                env.put("m", "cak_" + syncedAtMs + "_" + rollingDtnMsgSeq.incrementAndGet() + "_" + i + "_" + pathToken(gwId));
                env.put("s", gwId);
                env.put("sn", getLocalNodeName(appContext, gwId));
                env.put("d", "BROADCAST");
                env.put("ttl", SOS_CACHE_TTL);
                if (gzP != null && gzP.length() < rawP.length()) {
                    env.put("z", 1);
                    env.put("p", gzP);
                } else {
                    env.put("p", rawP);
                }
                sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
            } catch (Exception ignored) {}
        }
    }

    private void persistDtnCacheAtomic() {
        synchronized (dtnFileLock) {
            try {
                File dir = appContext.getFilesDir();
                File target = new File(dir, DTN_CACHE_FILENAME);
                File tmp = new File(dir, DTN_CACHE_FILENAME + ".tmp");
                JSONArray arr = new JSONArray();
                for (DtnCacheEntry e : dtnCache.values()) {
                    if (e != null) arr.put(e.toJson());
                }
                JSONObject root = new JSONObject();
                root.put("version", 1);
                root.put("updatedAt", System.currentTimeMillis());
                root.put("entries", arr);
                byte[] bytes = root.toString().getBytes(StandardCharsets.UTF_8);
                try (FileOutputStream fos = new FileOutputStream(tmp, false)) {
                    fos.write(bytes);
                    fos.flush();
                    fos.getFD().sync();
                }
                if (!tmp.renameTo(target)) {
                    try (FileOutputStream fos = new FileOutputStream(target, false)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    tmp.delete();
                }
            } catch (Exception e) {
                Log.w(TAG, "[DTN] Atomic cache write error: " + e.getMessage());
            }
        }
    }

    private void loadDtnCacheFromDisk() {
        synchronized (dtnFileLock) {
            File target = new File(appContext.getFilesDir(), DTN_CACHE_FILENAME);
            if (!target.exists()) return;
            try (FileInputStream fis = new FileInputStream(target)) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int r;
                while ((r = fis.read(buf)) != -1) bos.write(buf, 0, r);
                JSONObject root = new JSONObject(new String(bos.toByteArray(), StandardCharsets.UTF_8));
                JSONArray arr = root.optJSONArray("entries");
                long cutoffSec = (System.currentTimeMillis() - DTN_MAX_AGE_MS) / 1000L;
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        DtnCacheEntry e = DtnCacheEntry.fromJson(arr.optJSONObject(i));
                        if (e == null || e.ts < cutoffSec || isRawMacAddress(e.id) || isTestOrSimulatedPeer(e.id, e.nm)) continue;
                        dtnCache.put(e.id, e);
                        if ("SOS".equals(e.st) && !e.ack) activeSosIds.add(e.id);
                    }
                }
                Log.i(TAG, "[DTN] Loaded " + dtnCache.size() + " persisted DTN cache entries from disk");
            } catch (Exception e) {
                Log.w(TAG, "[DTN] Cache load error: " + e.getMessage());
            }
        }
    }

    // ── Gone-Silent Survival Ledger (Hybrid Phi-Accrual + SWIM Witness) ──────

    public void recordLocalShockTimestamp(long nowMs) {
        this.lastLocalShockMs = nowMs > 0 ? nowMs : System.currentTimeMillis();
        Log.i(TAG, "[GoneSilent] Recorded shock corroboration timestamp=" + this.lastLocalShockMs);
        // Re-evaluate immediately if any healthy peer is already missing
        if (!silentLedger.isEmpty()) {
            mainHandler.post(this::evaluateSilentPeers);
        }
    }

    private JSONObject buildSignedHeartbeatJson(String myNodeId, String myNodeName, long nowMs) {
        try {
            double useLat = hasLocalGps ? localLat : 0.0;
            double useLng = hasLocalGps ? localLng : 0.0;
            if (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001) {
                if (tryRefreshOsLastKnownGps()) {
                    useLat = localLat;
                    useLng = localLng;
                }
            }
            if (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001) return null;

            String curSt = activeSosIds.contains(myNodeId) ? "SOS" : "SAFE";
            boolean moved = cachedSignedHbJson == null
                || !isWithinMeters(cachedSignedHbLat, cachedSignedHbLng, useLat, useLng, 20.0);
            boolean batChanged = cachedSignedHbBat < 0 || Math.abs(localBatteryPct - cachedSignedHbBat) >= 5;
            boolean stChanged = !curSt.equals(cachedSignedHbSt);
            boolean expired = (nowMs - cachedSignedHbAtMs) >= 60_000L;

            if (!moved && !batChanged && !stChanged && !expired && cachedSignedHbJson != null) {
                return cachedSignedHbJson;
            }

            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            if (!crypto.isReady()) return null;

            int hbSeq = Math.max(localDtnSeq + 1, (int) ((nowMs / 1000L) & 0x7FFFFFFF));
            long tsSec = nowMs / 1000L;
            double useAcc = localGpsAcc > 0 ? localGpsAcc : 25.0;
            String canonical = NeerNetraCrypto.canonicalDtnMessage(
                myNodeId, crypto.getPubFingerprint10(), hbSeq, tsSec, curSt, useLat, useLng, localBatteryPct, false
            );
            String sig = crypto.signCanonical(canonical);
            if (sig == null || sig.isEmpty()) return null;

            JSONObject hb = new JSONObject();
            hb.put("id", myNodeId);
            hb.put("nm", myNodeName);
            hb.put("acc", useAcc);
            hb.put("ts", tsSec);
            hb.put("seq", hbSeq);
            hb.put("st", curSt);
            hb.put("bat", localBatteryPct > 0 ? localBatteryPct : 85);
            hb.put("pub", crypto.getPublicKeySpkiB64());
            hb.put("sig", sig);
            hb.put("pow", crypto.getPowNonce());
            if ("SOS".equals(curSt)) {
                hb.put("la", useLat);
                hb.put("ln", useLng);
                hb.put("sig_status", "VERIFIED");
            } else {
                JSONObject sealed = crypto.encryptSealedLocation(useLat, useLng, useAcc, myNodeName);
                if (sealed != null) {
                    hb.put("la", 0.0);
                    hb.put("ln", 0.0);
                    hb.put("epk", sealed.optString("epk", ""));
                    hb.put("iv", sealed.optString("iv", ""));
                    hb.put("ct", sealed.optString("ct", ""));
                    hb.put("grid", sealed.optString("grid", ""));
                    hb.put("sig_status", "SEALED");
                } else {
                    hb.put("la", useLat);
                    hb.put("ln", useLng);
                    hb.put("sig_status", "VERIFIED");
                }
            }

            cachedSignedHbJson = hb;
            cachedSignedHbAtMs = nowMs;
            cachedSignedHbLat = useLat;
            cachedSignedHbLng = useLng;
            cachedSignedHbBat = localBatteryPct;
            cachedSignedHbSt = curSt;
            return hb;
        } catch (Exception e) {
            return null;
        }
    }

    private void recordSignedHeartbeatForPeer(String senderId, JSONObject hbObj) {
        if (senderId == null || senderId.isEmpty() || hbObj == null) return;
        DtnCacheEntry inc = DtnCacheEntry.fromJson(hbObj);
        if (inc == null || !senderId.equalsIgnoreCase(inc.id)) return;
        try {
            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            boolean isSealed = inc.ct != null && !inc.ct.isEmpty() && inc.epk != null && !inc.epk.isEmpty() && inc.iv != null && !inc.iv.isEmpty();
            if (isSealed) {
                if (crypto.verifySealedHeader(inc.id, inc.pub, inc.sig, inc.pow) == -1) return;
                inc.sigStatus = "SEALED";
            } else {
                int vr = crypto.verifyDtnEntry(inc.id, inc.pub, inc.sig, inc.pow, inc.seq, inc.ts, inc.st, inc.la, inc.ln, inc.bat, inc.isStaleGps);
                if (vr != 1) return;
                inc.sigStatus = "VERIFIED";
            }
            PeerHealth ph = peerHealthMap.get(senderId);
            if (ph != null) {
                ph.lastSignedEntry = inc;
                if (inc.bat > 0) ph.lastBat = inc.bat;
            }
        } catch (Exception ignored) {}
    }

    private void recordPeerContact(String peerId, String name, int rssi, double lat, double lng, int bat, long nowMs) {
        if (peerId == null || peerId.isEmpty() || isRawMacAddress(peerId) || isTestOrSimulatedPeer(peerId, name)) return;
        String myNodeId = getOrCreateLocalNodeId(appContext);
        if (peerId.equalsIgnoreCase(myNodeId)) return;

        PeerHealth ph = peerHealthMap.computeIfAbsent(peerId, k -> {
            PeerHealth p = new PeerHealth();
            p.peerId = peerId;
            p.name = name != null && !name.isEmpty() ? name : ("Citizen [" + idSuffix(peerId) + "]");
            p.lastSeenMs = nowMs;
            return p;
        });
        synchronized (ph) {
            long delta = nowMs - ph.lastSeenMs;
            if (delta >= 1_500L && delta <= 120_000L) {
                ph.intervalsMs.add(delta);
                if (ph.intervalsMs.size() > 12) ph.intervalsMs.remove(0);
            }
            ph.lastSeenMs = nowMs;
            if (name != null && !name.isEmpty()) ph.name = name;
            if (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001) {
                ph.lat = lat;
                ph.lng = lng;
            }
            if (bat > 0 && bat <= 100) ph.lastBat = bat;
            if (rssi < 0 && rssi > -120) {
                ph.lastRssiDbm = rssi;
                ph.rssiHistory.add(rssi);
                if (ph.rssiHistory.size() > 5) ph.rssiHistory.remove(0);
                ph.rssiSlopeDb = computeRssiSlope(ph.rssiHistory);
            }
            ph.wasAlive = true;
        }
        // Keep peerHealthMap bounded
        if (peerHealthMap.size() > 250) {
            String oldestKey = null;
            long oldestTs = Long.MAX_VALUE;
            for (PeerHealth cand : peerHealthMap.values()) {
                if (cand.lastSeenMs < oldestTs) {
                    oldestTs = cand.lastSeenMs;
                    oldestKey = cand.peerId;
                }
            }
            if (oldestKey != null) peerHealthMap.remove(oldestKey);
        }
    }

    private void applyPeerWitness(String peerId, String witnessSenderId, long witnessTsMs) {
        if (peerId == null || peerId.isEmpty() || witnessTsMs <= 0L) return;
        long nowMs = System.currentTimeMillis();
        // Reject future witness timestamps (> 30s skew) or very old ones (> 10m)
        if (witnessTsMs > nowMs + 30_000L || nowMs - witnessTsMs > 600_000L) return;
        PeerHealth ph = peerHealthMap.get(peerId);
        if (ph == null) return;
        synchronized (ph) {
            if (witnessTsMs > ph.lastSeenMs) {
                ph.lastSeenMs = witnessTsMs;
                ph.wasAlive = true;
                if (silentLedger.containsKey(peerId)) {
                    recoverSilentPeer(peerId, "SWIM_WITNESS:" + idSuffix(witnessSenderId));
                }
            }
        }
    }

    private void recoverSilentPeer(String peerId, String reason) {
        if (peerId == null || peerId.isEmpty()) return;
        SilentLedgerEntry removed = silentLedger.remove(peerId);
        PeerHealth ph = peerHealthMap.get(peerId);
        if (ph != null) ph.wasAlive = true;
        if (removed != null) {
            Log.i(TAG, "[GoneSilent] Peer recovered: " + peerId + " via " + reason);
            recoveredPeersPendingSync.add(peerId);
            emitSilentLedgerUpdated();
            if (hasValidatedInternet && !removed.simulated) {
                flushSilentRecoveriesNow(peerId);
            }
        }
    }

    private void flushSilentRecoveriesNow(String victimId) {
        survivalUploadExecutor.execute(() -> {
            String base = (lastWorkingGatewayUrl != null && !lastWorkingGatewayUrl.isEmpty())
                ? lastWorkingGatewayUrl : "https://data-sih-three.vercel.app";
            HttpURLConnection conn = null;
            try {
                JSONObject body = new JSONObject();
                body.put("victim_id", victimId);
                body.put("action", "RECOVERED");
                body.put("resolved_by", getOrCreateLocalNodeId(appContext));
                URL url = new URL(base + "/api/survival/resolve");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(3000);
                conn.setReadTimeout(4000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                    os.flush();
                }
                int code = conn.getResponseCode();
                if (code >= 200 && code < 300) {
                    recoveredPeersPendingSync.remove(victimId);
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private static double computeRssiSlope(List<Integer> history) {
        if (history == null || history.size() < 2) return 0.0;
        int n = history.size();
        double sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
        for (int i = 0; i < n; i++) {
            double x = i;
            double y = history.get(i);
            sumX += x;
            sumY += y;
            sumXY += x * y;
            sumXX += x * x;
        }
        double denom = (n * sumXX) - (sumX * sumX);
        if (Math.abs(denom) < 1e-6) return 0.0;
        return ((n * sumXY) - (sumX * sumY)) / denom;
    }

    private static double computePhiAccrual(PeerHealth ph, long nowMs) {
        long elapsed = Math.max(0L, nowMs - ph.lastSeenMs);
        double mu = 7_000.0;
        double sigma = SILENT_SIGMA_FLOOR_MS;
        synchronized (ph) {
            if (!ph.intervalsMs.isEmpty()) {
                double sum = 0.0;
                for (Long v : ph.intervalsMs) sum += v;
                mu = Math.max(7_000.0, sum / ph.intervalsMs.size());
                if (ph.intervalsMs.size() >= 2) {
                    double var = 0.0;
                    for (Long v : ph.intervalsMs) {
                        double d = v - mu;
                        var += d * d;
                    }
                    sigma = Math.max(SILENT_SIGMA_FLOOR_MS, Math.sqrt(var / ph.intervalsMs.size()));
                }
            }
        }
        // Numerically stable normal-tail approximation (Akka/Cassandra-style logistic CDF)
        double z = (elapsed - mu) / sigma;
        if (z <= -3.0) return 0.0;
        double expTerm = Math.exp(-1.5976 * z - 0.070566 * z * z * z);
        double pLater = 1.0 / (1.0 + Math.exp(1.5976 * z + 0.070566 * z * z * z));
        if (Double.isNaN(pLater) || pLater <= 1e-12) return 12.0;
        if (Double.isInfinite(expTerm) || pLater >= 1.0) return 0.0;
        return Math.max(0.0, Math.min(12.0, -Math.log10(pLater)));
    }

    private synchronized void evaluateSilentPeers() {
        long nowMs = System.currentTimeMillis();
        lastSilentEvalRunMs = nowMs;

        // Prune very stale simulated/resolved entries (> 2h)
        silentLedger.entrySet().removeIf(en -> en.getValue() == null || (nowMs - en.getValue().detectedMs > 2 * 3_600_000L));

        int prevAlive = 0;
        int remainingAlive = 0;
        List<PeerHealth> newlySilent = new ArrayList<>();
        Map<String, Double> phiByPeer = new HashMap<>();

        for (PeerHealth ph : peerHealthMap.values()) {
            if (ph == null) continue;
            if (nowMs - ph.lastSeenMs > 30 * 60_000L) continue;
            if (ph.wasAlive) prevAlive++;
            double phi = computePhiAccrual(ph, nowMs);
            phiByPeer.put(ph.peerId, phi);
            long elapsed = nowMs - ph.lastSeenMs;
            if (elapsed >= SILENT_MIN_ELAPSED_MS && phi >= SILENT_PHI_TRIGGER) {
                if (!silentLedger.containsKey(ph.peerId)) {
                    newlySilent.add(ph);
                }
            } else if (phi < SILENT_PHI_LATE) {
                remainingAlive++;
            }
        }

        // SELF_ISOLATED Guard: if ALL >= 2 peers vanished simultaneously (our own BT/radio died), emit ZERO missing alerts!
        if (remainingAlive == 0 && prevAlive >= 2 && newlySilent.size() == prevAlive) {
            selfIsolatedFlag = true;
            Log.i(TAG, "[GoneSilent] SELF_ISOLATED guard suppressed false alert (all " + prevAlive + " peers lost together)");
            emitSilentLedgerUpdated();
            return;
        }
        selfIsolatedFlag = false;

        boolean changed = false;
        String myNodeId = getOrCreateLocalNodeId(appContext);
        boolean recentShock = lastLocalShockMs > 0L && (Math.abs(nowMs - lastLocalShockMs) <= SILENT_SHOCK_WINDOW_MS);

        for (PeerHealth ph : newlySilent) {
            double phi = phiByPeer.getOrDefault(ph.peerId, SILENT_PHI_TRIGGER);
            String cause;
            if (ph.lastBat > 0 && ph.lastBat <= SILENT_BATTERY_DEAD_PCT) {
                cause = "BATTERY_DEAD";
            } else if (ph.rssiSlopeDb <= -1.5 && ph.lastRssiDbm <= -88) {
                cause = "LEFT_RANGE";
            } else {
                cause = "SUSPECT_SILENT";
            }
            SilentLedgerEntry se = new SilentLedgerEntry();
            se.victimId = ph.peerId;
            se.victimName = ph.name != null ? ph.name : ("Citizen [" + idSuffix(ph.peerId) + "]");
            se.cause = cause;
            se.lat = (Math.abs(ph.lat) > 0.001 || Math.abs(ph.lng) > 0.001) ? ph.lat : localLat;
            se.lng = (Math.abs(ph.lat) > 0.001 || Math.abs(ph.lng) > 0.001) ? ph.lng : localLng;
            se.lastBat = ph.lastBat;
            se.lastRssiDbm = ph.lastRssiDbm;
            se.rssiSlope = ph.rssiSlopeDb;
            se.phi = phi;
            se.lastSeenMs = ph.lastSeenMs;
            se.detectedMs = nowMs;
            se.shockCorroborated = recentShock && "SUSPECT_SILENT".equals(cause);
            se.witnesses.add(myNodeId);
            ph.wasAlive = false;

            se.witnessClaimJson = buildSignedWitnessClaimJson(se, ph);
            silentLedger.put(se.victimId, se);
            changed = true;
            Log.w(TAG, "[GoneSilent] Detected " + se.victimId + " cause=" + se.cause + " phi=" + String.format(Locale.US, "%.1f", phi) + " bat=" + se.lastBat + "%");
        }

        // Escalate healthy vanished peers within 15s & 100m -> SILENT_CLUSTER
        List<SilentLedgerEntry> healthySilent = new ArrayList<>();
        for (SilentLedgerEntry se : silentLedger.values()) {
            if (se == null || "BATTERY_DEAD".equals(se.cause) || "LEFT_RANGE".equals(se.cause)) continue;
            if (se.lastBat > SILENT_HEALTHY_BAT_PCT) healthySilent.add(se);
        }
        int totalN = Math.max(3, peerHealthMap.size() + 1);
        int clusterThr = totalN <= 6 ? 2 : Math.max(3, (int) Math.ceil(totalN / 3.0));
        for (SilentLedgerEntry se : healthySilent) {
            int nearCount = 0;
            for (SilentLedgerEntry other : healthySilent) {
                if (Math.abs(se.detectedMs - other.detectedMs) <= SILENT_CLUSTER_WINDOW_MS
                        && (Math.abs(se.lat) < 0.001 || Math.abs(other.lat) < 0.001
                            || isWithinMeters(se.lat, se.lng, other.lat, other.lng, SILENT_CLUSTER_RADIUS_M))) {
                    nearCount++;
                }
            }
            if (nearCount >= clusterThr && !"SILENT_CLUSTER".equals(se.cause)) {
                se.cause = "SILENT_CLUSTER";
                if (recentShock) se.shockCorroborated = true;
                PeerHealth ph = peerHealthMap.get(se.victimId);
                if (ph != null && !se.simulated) {
                    se.witnessClaimJson = buildSignedWitnessClaimJson(se, ph);
                }
                se.uploaded = false;
                changed = true;
            }
        }

        if (changed) {
            for (SilentLedgerEntry se : silentLedger.values()) {
                if (se != null && se.witnessClaimJson != null && !se.uploaded &&
                        ("SUSPECT_SILENT".equals(se.cause) || "SILENT_CLUSTER".equals(se.cause))) {
                    broadcastSilentWitnessClaim(se.witnessClaimJson);
                }
            }
            emitSilentLedgerUpdated();
            if (hasValidatedInternet) {
                flushSilentClaimsNow();
            }
        }
    }

    private JSONObject buildSignedWitnessClaimJson(SilentLedgerEntry se, PeerHealth ph) {
        if (se == null) return null;
        try {
            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            if (!crypto.isReady()) return null;

            JSONObject victimJson = null;
            if (ph != null && ph.lastSignedEntry != null) {
                victimJson = ph.lastSignedEntry.toJson();
            }
            if (victimJson == null) return null; // Never emit unsigned witness claims!

            int vSeq = victimJson.optInt("seq", 1);
            long vTsSec = victimJson.optLong("ts", se.lastSeenMs / 1000L);
            if (vTsSec > 10_000_000_000L) vTsSec = vTsSec / 1000L;
            long detectedSec = se.detectedMs / 1000L;
            String myNodeId = getOrCreateLocalNodeId(appContext);

            String canonical = NeerNetraCrypto.canonicalWitnessMessage(
                myNodeId, se.victimId, vSeq, vTsSec, se.cause, se.phi,
                se.lastBat, se.shockCorroborated, detectedSec
            );
            String wSig = crypto.signCanonical(canonical);
            if (wSig == null || wSig.isEmpty()) return null;

            JSONObject claim = new JSONObject();
            claim.put("witness_id", myNodeId);
            claim.put("witness_name", getLocalNodeName(appContext, myNodeId));
            claim.put("witness_pub", crypto.getPublicKeySpkiB64());
            claim.put("witness_pow", crypto.getPowNonce());
            claim.put("witness_sig", wSig);
            claim.put("victim_entry", victimJson);
            claim.put("cause", se.cause);
            claim.put("phi", Math.round(se.phi * 10.0) / 10.0);
            claim.put("last_rssi_dbm", se.lastRssiDbm);
            claim.put("rssi_slope", Math.round(se.rssiSlope * 100.0) / 100.0);
            claim.put("last_bat", se.lastBat);
            claim.put("shock_corroborated", se.shockCorroborated);
            claim.put("detected_ts", detectedSec);
            claim.put("simulated", se.simulated);
            return claim;
        } catch (Exception e) {
            Log.w(TAG, "[GoneSilent] buildSignedWitnessClaimJson error: " + e.getMessage());
            return null;
        }
    }

    private void broadcastSilentWitnessClaim(JSONObject claim) {
        if (claim == null) return;
        try {
            String myNodeId = getOrCreateLocalNodeId(appContext);
            JSONObject env = new JSONObject();
            env.put("t", PKT_SILENT_WITNESS);
            env.put("type", "SILENT_WITNESS");
            env.put("m", "sw_" + System.currentTimeMillis() + "_" + rollingDtnMsgSeq.incrementAndGet() + "_" + pathToken(myNodeId));
            env.put("s", myNodeId);
            env.put("sn", getLocalNodeName(appContext, myNodeId));
            env.put("d", "BROADCAST");
            env.put("ttl", 32);
            env.put("p", claim.toString());
            sendBytesToAllTransports(env.toString().getBytes(StandardCharsets.UTF_8), null, null);
        } catch (Exception ignored) {}
    }

    private void handleIncomingSilentWitness(String senderId, JSONObject payloadObj) {
        if (payloadObj == null) return;
        try {
            JSONObject vObj = payloadObj.optJSONObject("victim_entry");
            String witnessId = payloadObj.optString("witness_id", senderId);
            String witnessPub = payloadObj.optString("witness_pub", "");
            String witnessSig = payloadObj.optString("witness_sig", "");
            String witnessPow = payloadObj.optString("witness_pow", "");
            if (vObj == null || witnessId.isEmpty() || witnessPub.isEmpty() || witnessSig.isEmpty()) return;

            String victimId = vObj.optString("id", "").trim();
            if (victimId.isEmpty() || victimId.equalsIgnoreCase(getOrCreateLocalNodeId(appContext))) return;
            if (witnessId.equalsIgnoreCase(victimId)) return;

            NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
            if (crypto.isPeerBanned(witnessId)) return;

            String cause = payloadObj.optString("cause", "SUSPECT_SILENT");
            double phi = payloadObj.optDouble("phi", SILENT_PHI_TRIGGER);
            int lastBat = payloadObj.optInt("last_bat", vObj.optInt("bat", 80));
            boolean shock = payloadObj.optBoolean("shock_corroborated", false);
            long detectedSec = payloadObj.optLong("detected_ts", System.currentTimeMillis() / 1000L);
            int vSeq = vObj.optInt("seq", 1);
            long vTsSec = vObj.optLong("ts", detectedSec);
            if (vTsSec > 10_000_000_000L) vTsSec = vTsSec / 1000L;

            if (witnessPow != null && !witnessPow.isEmpty() && !NeerNetraCrypto.verifySybilPow(witnessPub, witnessPow, 12)) {
                crypto.recordBadSignature(witnessId);
                return;
            }
            String wCanonical = NeerNetraCrypto.canonicalWitnessMessage(
                witnessId, victimId, vSeq, vTsSec, cause, phi, lastBat, shock, detectedSec
            );
            if (!crypto.verifyEcdsa(witnessPub, wCanonical, witnessSig)) {
                crypto.recordBadSignature(witnessId);
                Log.w(TAG, "[GoneSilent] Rejected invalid witness signature from " + witnessId);
                return;
            }

            SilentLedgerEntry se = silentLedger.get(victimId);
            if (se == null) {
                se = new SilentLedgerEntry();
                se.victimId = victimId;
                se.victimName = vObj.optString("nm", "Citizen [" + idSuffix(victimId) + "]");
                se.cause = cause;
                se.lat = vObj.optDouble("la", 0.0);
                se.lng = vObj.optDouble("ln", 0.0);
                se.lastBat = lastBat;
                se.lastRssiDbm = payloadObj.optInt("last_rssi_dbm", -70);
                se.rssiSlope = payloadObj.optDouble("rssi_slope", 0.0);
                se.phi = phi;
                se.lastSeenMs = vTsSec * 1000L;
                se.detectedMs = detectedSec * 1000L;
                se.shockCorroborated = shock;
                se.simulated = payloadObj.optBoolean("simulated", false);
                se.witnessClaimJson = payloadObj;
                silentLedger.put(victimId, se);
            } else {
                if ("SILENT_CLUSTER".equals(cause)) se.cause = "SILENT_CLUSTER";
                if (shock) se.shockCorroborated = true;
            }
            se.witnesses.add(witnessId);
            emitSilentLedgerUpdated();
            if (hasValidatedInternet && !se.uploaded) {
                flushSilentClaimsNow();
            }
        } catch (Exception e) {
            Log.w(TAG, "[GoneSilent] handleIncomingSilentWitness error: " + e.getMessage());
        }
    }

    public void flushSilentClaimsNow() {
        survivalUploadExecutor.execute(() -> {
            List<SilentLedgerEntry> pending = new ArrayList<>();
            for (SilentLedgerEntry se : silentLedger.values()) {
                if (se != null && !se.uploaded && se.witnessClaimJson != null &&
                        ("SUSPECT_SILENT".equals(se.cause) || "SILENT_CLUSTER".equals(se.cause))) {
                    pending.add(se);
                }
            }
            if (pending.isEmpty()) return;

            String base = (lastWorkingGatewayUrl != null && !lastWorkingGatewayUrl.isEmpty())
                ? lastWorkingGatewayUrl : "https://data-sih-three.vercel.app";
            for (SilentLedgerEntry se : pending) {
                HttpURLConnection conn = null;
                try {
                    URL url = new URL(base + "/api/survival/report");
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("POST");
                    conn.setConnectTimeout(3500);
                    conn.setReadTimeout(5000);
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json");
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(se.witnessClaimJson.toString().getBytes(StandardCharsets.UTF_8));
                        os.flush();
                    }
                    int code = conn.getResponseCode();
                    if (code >= 200 && code < 300) {
                        se.uploaded = true;
                        Log.i(TAG, "[GoneSilent] Uploaded verified witness claim for " + se.victimId + " -> HTTP " + code);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "[GoneSilent] upload error: " + e.getMessage());
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }
            emitSilentLedgerUpdated();
        });
    }

    public WritableMap simulateSilentCluster(int count) {
        int n = Math.max(2, Math.min(6, count));
        double useLat = hasLocalGps ? localLat : 0.0;
        double useLng = hasLocalGps ? localLng : 0.0;
        if (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001) {
            if (tryRefreshOsLastKnownGps()) {
                useLat = localLat;
                useLng = localLng;
            }
        }
        if (Math.abs(useLat) < 0.001 && Math.abs(useLng) < 0.001) {
            WritableMap err = getSilentLedgerStatusMap();
            err.putString("error", "Real GPS lock required before simulating silence cluster.");
            return err;
        }

        long nowMs = System.currentTimeMillis();
        long tsSec = nowMs / 1000L;
        this.lastLocalShockMs = nowMs;
        String myNodeId = getOrCreateLocalNodeId(appContext);
        NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);

        double[][] offsets = new double[][]{
            { 0.00012, 0.00008 }, { -0.00015, 0.00011 }, { 0.00009, -0.00014 },
            { -0.00011, -0.00010 }, { 0.00018, -0.00006 }, { -0.00007, 0.00017 }
        };
        int[] bats = new int[]{ 68, 54, 72, 41, 63, 79 };

        for (int i = 0; i < n; i++) {
            String vid = "sim_silent_" + idSuffix(myNodeId) + "_" + (i + 1);
            String vname = "Citizen [Sim " + (i + 1) + "]";
            double vLat = useLat + offsets[i % offsets.length][0];
            double vLng = useLng + offsets[i % offsets.length][1];
            int vBat = bats[i % bats.length];

            JSONObject victimJson = crypto.buildDemoSignedVictimEntry(vid, vname, vLat, vLng, 15.0, vBat, tsSec - 30L, 10 + i);
            if (victimJson == null) continue;

            SilentLedgerEntry se = new SilentLedgerEntry();
            se.victimId = vid;
            se.victimName = vname;
            se.cause = "SILENT_CLUSTER";
            se.lat = vLat;
            se.lng = vLng;
            se.lastBat = vBat;
            se.lastRssiDbm = -64 - (i * 2);
            se.rssiSlope = -0.2;
            se.phi = 7.4 + (i * 0.4);
            se.lastSeenMs = (tsSec - 30L) * 1000L;
            se.detectedMs = nowMs;
            se.shockCorroborated = true;
            se.simulated = true;
            se.uploaded = false;
            se.witnesses.add(myNodeId);

            try {
                String canonical = NeerNetraCrypto.canonicalWitnessMessage(
                    myNodeId, vid, 10 + i, tsSec - 30L, se.cause, se.phi, vBat, true, tsSec
                );
                String wSig = crypto.signCanonical(canonical);
                JSONObject claim = new JSONObject();
                claim.put("witness_id", myNodeId);
                claim.put("witness_name", getLocalNodeName(appContext, myNodeId));
                claim.put("witness_pub", crypto.getPublicKeySpkiB64());
                claim.put("witness_pow", crypto.getPowNonce());
                claim.put("witness_sig", wSig);
                claim.put("victim_entry", victimJson);
                claim.put("cause", se.cause);
                claim.put("phi", Math.round(se.phi * 10.0) / 10.0);
                claim.put("last_rssi_dbm", se.lastRssiDbm);
                claim.put("rssi_slope", se.rssiSlope);
                claim.put("last_bat", vBat);
                claim.put("shock_corroborated", true);
                claim.put("detected_ts", tsSec);
                claim.put("simulated", true);
                se.witnessClaimJson = claim;
                broadcastSilentWitnessClaim(claim);
            } catch (Exception ignored) {}

            silentLedger.put(vid, se);
        }

        emitSilentLedgerUpdated();
        if (hasValidatedInternet) {
            flushSilentClaimsNow();
        }
        return getSilentLedgerStatusMap();
    }

    public WritableMap clearSilentLedger() {
        silentLedger.clear();
        selfIsolatedFlag = false;
        emitSilentLedgerUpdated();
        return getSilentLedgerStatusMap();
    }

    public WritableMap getSilentLedgerStatusMap() {
        WritableMap out = Arguments.createMap();
        WritableArray arr = Arguments.createArray();
        int suspectCount = 0;
        int clusterCount = 0;
        int batteryDeadCount = 0;
        int leftRangeCount = 0;
        boolean shockActive = lastLocalShockMs > 0L && (System.currentTimeMillis() - lastLocalShockMs <= SILENT_SHOCK_WINDOW_MS);

        for (SilentLedgerEntry se : silentLedger.values()) {
            if (se == null) continue;
            if ("SILENT_CLUSTER".equals(se.cause)) clusterCount++;
            else if ("SUSPECT_SILENT".equals(se.cause)) suspectCount++;
            else if ("BATTERY_DEAD".equals(se.cause)) batteryDeadCount++;
            else if ("LEFT_RANGE".equals(se.cause)) leftRangeCount++;

            WritableMap em = Arguments.createMap();
            em.putString("victimId", se.victimId);
            em.putString("victimName", se.victimName != null ? se.victimName : se.victimId);
            em.putString("cause", se.cause);
            em.putDouble("lat", se.lat);
            em.putDouble("lng", se.lng);
            em.putInt("lastBat", se.lastBat);
            em.putInt("lastRssiDbm", se.lastRssiDbm);
            em.putDouble("rssiSlope", se.rssiSlope);
            em.putDouble("phi", se.phi);
            em.putDouble("lastSeenMs", se.lastSeenMs);
            em.putDouble("detectedMs", se.detectedMs);
            em.putBoolean("shockCorroborated", se.shockCorroborated);
            em.putBoolean("simulated", se.simulated);
            em.putBoolean("uploaded", se.uploaded);
            em.putInt("witnessCount", se.witnesses.size());
            arr.pushMap(em);
        }

        out.putInt("trackingCount", peerHealthMap.size());
        out.putInt("silentCount", suspectCount + clusterCount);
        out.putInt("suspectCount", suspectCount);
        out.putInt("clusterCount", clusterCount);
        out.putInt("batteryDeadCount", batteryDeadCount);
        out.putInt("leftRangeCount", leftRangeCount);
        out.putBoolean("selfIsolated", selfIsolatedFlag);
        out.putBoolean("shockCorroborated", shockActive);
        out.putDouble("lastEvalMs", lastSilentEvalRunMs);
        NeerNetraCrypto crypto = NeerNetraCrypto.getInstance(appContext);
        out.putString("cryptoFp10", crypto.getPubFingerprint10());
        out.putBoolean("cryptoReady", crypto.isReady());
        out.putArray("entries", arr);
        return out;
    }

    private void emitSilentLedgerUpdated() {
        try {
            emitEventMapToReactNative("onNativeSilentLedgerUpdated", getSilentLedgerStatusMap());
        } catch (Exception ignored) {}
    }

    public WritableMap getDtnCacheStatusMap() {
        WritableMap m = Arguments.createMap();
        int total = 0, pending = 0, synced = 0, sosPending = 0;
        WritableArray entriesArr = Arguments.createArray();
        String myNodeId = getOrCreateLocalNodeId(appContext);
        for (DtnCacheEntry e : dtnCache.values()) {
            if (e == null) continue;
            total++;
            if (e.ack) synced++;
            else {
                pending++;
                if ("SOS".equals(e.st)) sosPending++;
            }
            boolean isSealed = e.ct != null && !e.ct.isEmpty() && e.epk != null && !e.epk.isEmpty();
            double displayLat = e.la;
            double displayLng = e.ln;
            if (isSealed && myNodeId.equalsIgnoreCase(e.id) && hasLocalGps) {
                displayLat = localLat;
                displayLng = localLng;
            }
            WritableMap em = Arguments.createMap();
            em.putString("id", e.id);
            em.putString("nm", e.nm != null ? e.nm : "");
            em.putDouble("la", displayLat);
            em.putDouble("ln", displayLng);
            em.putDouble("acc", e.acc);
            em.putDouble("ts", e.ts);
            em.putInt("seq", e.seq);
            em.putString("st", e.st != null ? e.st : "SAFE");
            em.putString("sos", e.sos != null ? e.sos : "");
            em.putInt("bat", e.bat);
            em.putInt("hop", e.hop);
            em.putBoolean("ack", e.ack);
            em.putBoolean("isStaleGps", e.isStaleGps);
            em.putString("sigStatus", e.sigStatus != null ? e.sigStatus : "LEGACY_UNSIGNED");
            em.putBoolean("sealed", isSealed);
            if (e.grid != null && !e.grid.isEmpty()) em.putString("grid", e.grid);
            if (e.pub != null && !e.pub.isEmpty()) em.putString("pub", e.pub);
            if (e.pow != null && !e.pow.isEmpty()) em.putString("pow", e.pow);
            WritableArray pathArr = Arguments.createArray();
            if (e.path != null) {
                for (String s : e.path) pathArr.pushString(s);
            }
            em.putArray("path", pathArr);
            entriesArr.pushMap(em);
        }
        m.putString("state", dtnState.name());
        m.putBoolean("manualDisasterMode", manualDisasterMode);
        m.putBoolean("zoneDisasterActive", isZoneDisasterEffective());
        m.putString("disasterReason", disasterReason != null ? disasterReason : "");
        m.putBoolean("hasValidatedInternet", hasValidatedInternet);
        m.putInt("consecutiveUploadFailures", consecutiveUploadFailures.get());
        m.putInt("cachedCount", total);
        m.putInt("pendingCount", pending);
        m.putInt("syncedCount", synced);
        m.putInt("sosPendingCount", sosPending);
        m.putDouble("lastUploadAtMs", lastDtnUploadAtMs);
        m.putInt("lastUploadedCount", lastDtnUploadedCount);
        m.putString("lastUploadError", lastDtnUploadError != null ? lastDtnUploadError : "");
        m.putString("lastGatewayId", lastGatewayId != null ? lastGatewayId : "");
        m.putString("lastWorkingGatewayUrl", lastWorkingGatewayUrl != null ? lastWorkingGatewayUrl : "");
        m.putBoolean("reachableNetwork", hasReachableNetworkForUpload());
        m.putBoolean("bleOnlyMode", bleOnlyMode);
        m.putBoolean("leCodedPhySupported", isLeCodedPhySupported());
        m.putInt("outboxCount", outboxBuffer.size());
        m.putInt("batteryPct", localBatteryPct);
        m.putInt("maxNodes", DTN_MAX_NODES);
        m.putInt("bucketCount", DTN_BUCKET_COUNT);
        m.putDouble("trickleIntervalMs", dtnTrickleIntervalMs);
        m.putInt("trickleSuppressedCount", dtnTrickleSuppressedCount.get());
        int readyPeriphs = 0;
        for (Boolean ok : peripheralReady.values()) {
            if (Boolean.TRUE.equals(ok)) readyPeriphs++;
        }
        int centralsCount;
        synchronized (connectedCentrals) {
            centralsCount = connectedCentrals.size();
        }
        m.putInt("connectedCentrals", centralsCount);
        m.putInt("connectedPeripherals", connectedPeripherals.size());
        m.putInt("readyPeripherals", readyPeriphs);
        m.putString("lastTxStatus", lastTxStatus != null ? lastTxStatus : "IDLE");
        m.putString("lastConnectError", lastConnectError != null ? lastConnectError : "");
        m.putDouble("lastTxTimestampMs", lastTxTimestampMs);
        m.putDouble("lastRxTimestampMs", lastRxTimestampMs);
        m.putString("localNodeId", getOrCreateLocalNodeId(appContext));
        m.putInt("managedSuppressedCount", managedSuppressedCount.get());
        m.putArray("entries", entriesArr);
        return m;
    }

    private void emitDtnCacheUpdated() {
        try {
            emitEventMapToReactNative("onDtnCacheUpdated", getDtnCacheStatusMap());
        } catch (Exception ignored) {}
    }

    // ── Event Emitters ───────────────────────────────────────────────────────
    private void emitPeerFound(String id, String name, int rssi, int hopCount, int distM, String bleAddr, String transport) {
        try {
            WritableMap m = Arguments.createMap();
            m.putString("id", id);
            m.putString("name", name != null ? name : ("Citizen [" + idSuffix(id) + "]"));
            m.putInt("rssi", rssi);
            m.putInt("hopCount", hopCount);
            m.putInt("distanceMeters", distM);
            if (bleAddr != null) m.putString("bleAddress", bleAddr);
            m.putString("transport", transport != null ? transport : "ble");
            emitEventMapToReactNative("onNativePeerFound", m);
        } catch (Exception ignored) {}
    }

    private void emitEventToReactNative(String eventName, String data) {
        try {
            ReactApplicationContext rc = NeerNetraGattModule.getStaticReactContext();
            if (rc != null && rc.hasActiveReactInstance()) {
                rc.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit(eventName, data);
            }
        } catch (Exception ignored) {}
    }

    private void emitEventMapToReactNative(String eventName, WritableMap data) {
        try {
            ReactApplicationContext rc = NeerNetraGattModule.getStaticReactContext();
            if (rc != null && rc.hasActiveReactInstance()) {
                rc.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit(eventName, data);
            }
        } catch (Exception ignored) {}
    }

    public synchronized void restartNativeScanning() {
        if (!isRunning) return;
        try {
            if (nativeScanner != null && isScanningNative && nativeScanCallback != null) {
                nativeScanner.stopScan(nativeScanCallback);
                isScanningNative = false;
            }
        } catch (Exception ignored) {}
        mainHandler.postDelayed(() -> {
            if (isRunning) startNativeScanning();
        }, 1000L);
    }

    public synchronized void stopMeshEngine() {
        try {
            mainHandler.removeCallbacks(gossipRunnable);
            mainHandler.removeCallbacks(maintenanceRunnable);
            mainHandler.removeCallbacks(dtnDigestRunnable);
            mainHandler.removeCallbacks(silentEvalRunnable);
            for (Runnable r : pendingReverseConnects.values()) mainHandler.removeCallbacks(r);
            pendingReverseConnects.clear();
            for (Runnable r : pendingAckFallbacks.values()) mainHandler.removeCallbacks(r);
            pendingAckFallbacks.clear();
            for (Runnable r : pendingManagedRelays.values()) mainHandler.removeCallbacks(r);
            pendingManagedRelays.clear();
            relayHeardCounts.clear();
            relayHeardFromLinks.clear();
            stopAllAdvertising();
            if (nativeScanner != null && nativeScanCallback != null && isScanningNative) {
                try { nativeScanner.stopScan(nativeScanCallback); } catch (Exception ignored) {}
                isScanningNative = false;
            }
            cleanupBleConnections();
            if (gattServer != null) {
                try { gattServer.close(); } catch (Exception ignored) {}
                gattServer = null;
            }
            isRunning = false;
            nativePeerLastSeen.clear();
            Log.i(TAG, "Dual-role native BLE Mesh Engine stopped");
        } catch (Exception ignored) {}
    }

    public synchronized void pokeRadio() {
        try {
            if (!isRunning || (bluetoothAdapter != null && bluetoothAdapter.isEnabled() && gattServer == null)) {
                isRunning = false;
                String nodeId = getOrCreateLocalNodeId(appContext);
                startMeshEngine(getLocalNodeName(appContext, nodeId));
            } else if (!isScanningNative) {
                startNativeScanning();
            }
            if (!bleOnlyMode) {
                NeerNetraWifiMeshManager.getInstance(appContext).startWifiMesh();
            }
        } catch (Exception e) {
            Log.w(TAG, "pokeRadio error: " + e.getMessage());
        }
    }
}
