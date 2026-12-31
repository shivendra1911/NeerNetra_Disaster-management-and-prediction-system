package com.neernetra.disaster;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

/** BLE-only diagnostic. No GPS, alerts, relay estimates or cloud traffic.
 * Paths are reported by peers, not authenticated delivery receipts. */
final class BleRouteCheck {
    interface Radio { int send(String frame, String exclude); }
    interface Result { void finish(String message, long elapsed); }

    static final String PREFIX = "!N1|";
    static final long TIMEOUT = 30_000;
    private static final int LIMIT = 32;
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{1,64}");
    private static final Pattern PATH = Pattern.compile("[A-Za-z0-9_-]{1,8}(,[A-Za-z0-9_-]{1,8}){0,32}");
    private final Map<String, Long> seen = new LinkedHashMap<>();
    private String current, target;
    private long started;
    private Result pending;

    private static String token(String id) {
        return id.substring(Math.max(0, id.length() - 8));
    }

    synchronized String start(String me, String to, long now, Radio radio, Result result) {
        if (pending != null) { result.finish("A check is already running.", -1); return null; }
        if (!ID.matcher(me).matches() || !ID.matcher(to).matches() || me.equalsIgnoreCase(to)) {
            result.finish("Choose a different phone's node ID.", -1);
            return null;
        }
        String id = UUID.randomUUID().toString().replace("-", "");
        current = id;
        started = now;
        target = to;
        pending = result;
        if (radio.send(PREFIX + id + "|" + me + "|" + to + "|" + token(me) + "|", null) == 0) {
            finish("No BLE link available. Connect a nearby relay first.");
        }
        return id;
    }

    private void finish(String text) { finish(text, -1); }

    private void finish(String text, long elapsed) {
        Result result = pending;
        pending = null;
        current = null;
        result.finish(text, elapsed);
    }

    synchronized void timeout(String id) {
        if (pending != null && current.equals(id)) finish("No reply in 30 s. Delivery unconfirmed.");
    }

    synchronized void receive(String me, String from, String frame, long now, Radio radio) {
        if (frame.length() > 820 || !frame.startsWith(PREFIX) || !ID.matcher(me).matches()) return;
        String[] f = frame.split("[|]", -1);
        if (f.length != 6 || !f[1].matches("[a-f0-9]{32}") || !ID.matcher(f[2]).matches()
                || !ID.matcher(f[3]).matches() || f[2].equals(f[3]) || !PATH.matcher(f[4]).matches()) return;
        boolean reply = !f[5].isEmpty();
        if (reply && (!PATH.matcher(f[5]).matches() || !f[4].endsWith("," + token(f[3])))) return;
        String route = reply ? f[5] : f[4];
        if (me.equals(reply ? f[3] : f[2]) || route.split(",").length > LIMIT) return;
        String key = f[1] + (reply ? "R" : "Q");
        Long last = seen.get(key);
        if (last != null && now - last <= TIMEOUT * 2) return;
        if (seen.size() >= 512) seen.remove(seen.keySet().iterator().next());
        seen.put(key, now);
        String path = route + "," + token(me);
        String head = PREFIX + f[1] + "|" + f[2] + "|" + f[3] + "|";
        if (!reply && me.equals(f[3])) {
            radio.send(head + path + "|" + token(me), null);
        } else if (reply && me.equals(f[2])) {
            if (!f[1].equals(current) || !f[3].equals(target) || now - started > TIMEOUT) return;
            finish("BLE reply in " + (now - started) + " ms\nOut (" + (f[4].split(",").length - 1)
                + " hops)  " + f[4].replace(",", " → ") + "\nBack (" + (path.split(",").length - 1)
                + " hops)  " + path.replace(",", " → "), now - started);
        } else if (path.split(",").length <= LIMIT) {
            radio.send(head + (reply ? f[4] + "|" + path : path + "|"), from);
        }
    }
}
