package com.neernetra.disaster;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.BatteryManager;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * MeshHeartbeatReceiver
 * =====================
 * BroadcastReceiver triggered by AlarmManager.setExactAndAllowWhileIdle() every 15 minutes.
 * Guarantees Doze-proof 24/7 background persistence WITHOUT fabricated coordinates or battery:
 *  1. Pokes Bluetooth and Wi-Fi radios and triggers a signed native gossip beacon.
 *  2. Sends real cached GPS + real battery level to the HTTPS portal ONLY when a real fix exists.
 *  3. Reschedules the next exact heartbeat alarm.
 */
public class MeshHeartbeatReceiver extends BroadcastReceiver {

    private static final String TAG = "MeshHeartbeatReceiver";
    public static final String ACTION_MESH_HEARTBEAT = "com.neernetra.disaster.ACTION_MESH_HEARTBEAT";
    private static final String PORTAL_SYNC_URL = "https://data-sih-three.vercel.app/api/location/sync";

    private static int readRealBatteryPct(Context context) {
        try {
            Intent bat = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (bat != null) {
                int level = bat.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                int scale = bat.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                if (level >= 0 && scale > 0) {
                    return Math.max(1, Math.min(100, (level * 100) / scale));
                }
            }
        } catch (Exception ignored) {}
        return -1;
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_MESH_HEARTBEAT.equals(intent.getAction())) {
            return;
        }

        Log.i(TAG, "[15-Min Heartbeat] Triggered via AlarmManager.setExactAndAllowWhileIdle");

        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wakeLock = null;
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "neernetra:HeartbeatWakeLock");
            wakeLock.acquire(15000);
        }

        final PowerManager.WakeLock finalWakeLock = wakeLock;

        new Thread(() -> {
            try {
                NeerNetraNativeMeshManager nativeMesh = NeerNetraNativeMeshManager.getInstance(context);
                nativeMesh.pokeRadio();
                nativeMesh.broadcastSignedBeaconNow();

                String nodeId = NeerNetraNativeMeshManager.getOrCreateLocalNodeId(context);
                String nodeName = NeerNetraNativeMeshManager.getLocalNodeName(context, nodeId);
                int realBattery = readRealBatteryPct(context);

                sendBackgroundHttpTelemetry(nativeMesh, nodeId, nodeName, realBattery);
            } catch (Exception e) {
                Log.w(TAG, "Heartbeat routine warning: " + e.getMessage());
            } finally {
                NeerNetraMeshService.schedulePeriodicMeshHeartbeatAlarm(context);
                if (finalWakeLock != null && finalWakeLock.isHeld()) {
                    try { finalWakeLock.release(); } catch (Exception ignored) {}
                }
            }
        }, "NeerNetra-HeartbeatWorker").start();
    }

    private void sendBackgroundHttpTelemetry(NeerNetraNativeMeshManager nativeMesh, String nodeId, String nodeName, int batteryPct) {
        double lat = nativeMesh.getLastValidLat();
        double lng = nativeMesh.getLastValidLng();
        long fixMs = nativeMesh.getLastValidFixMs();
        long ageMs = System.currentTimeMillis() - fixMs;
        // Never upload fabricated coordinates or stale > 6h fixes
        if (fixMs <= 0L || ageMs > 6L * 3600_000L || (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001)) {
            Log.d(TAG, "Skipping background HTTP sync — no fresh real GPS fix cached.");
            return;
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(PORTAL_SYNC_URL);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setDoOutput(true);

            JSONObject body = new JSONObject();
            body.put("device_uuid", nodeId);
            body.put("name", nodeName);
            body.put("lat", lat);
            body.put("lng", lng);
            body.put("status", "SAFE");
            body.put("sos_type", "CHECKIN");
            if (batteryPct > 0) body.put("battery_pct", batteryPct);
            body.put("notes", nodeName + " | 15-min background heartbeat");

            byte[] outBytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(outBytes);
                os.flush();
            }

            int code = conn.getResponseCode();
            Log.d(TAG, "Background heartbeat sent to portal (HTTP " + code + ")");
        } catch (Exception e) {
            Log.d(TAG, "Offline during heartbeat cloud sync: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
