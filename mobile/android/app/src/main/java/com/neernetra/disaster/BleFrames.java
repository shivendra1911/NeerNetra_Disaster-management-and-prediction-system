package com.neernetra.disaster;

import java.io.ByteArrayOutputStream;
import java.util.*;

/** Same wire format for GATT writes, notifications and sliced Wi-Fi frames. */
final class BleFrames {
    private static final class Parts {
        final byte[][] slices;
        long last;
        int received;
        Parts(int count) { slices = new byte[count][]; }
    }
    private final LinkedHashMap<String, Parts> pending = new LinkedHashMap<>();

    synchronized byte[] accept(String link, byte[] frame, long now) {
        if (frame.length == 0) return null;
        if (frame[0] != 0x53 && frame[0] != 0x54) return frame;
        int header = frame[0] == 0x53 ? 4 : 6;
        if (frame.length <= header) return null;
        int index = header == 4 ? frame[2] & 255 : ((frame[2] & 255) << 8) | (frame[3] & 255);
        int total = header == 4 ? frame[3] & 255 : ((frame[4] & 255) << 8) | (frame[5] & 255);
        if (total < 2 || total > 8192 || index >= total) return null;
        pending.values().removeIf(parts -> now - parts.last > 30_000);
        String key = link + "/" + header + "/" + frame[1];
        Parts parts = pending.get(key);
        if (parts == null || parts.slices.length != total ||
                (index == 0 && parts.slices[0] != null && !Arrays.equals(parts.slices[0],
                    Arrays.copyOfRange(frame, header, frame.length)))) {
            if (pending.size() >= 96) pending.remove(pending.keySet().iterator().next());
            parts = new Parts(total);
            pending.put(key, parts);
        }
        parts.last = now;
        if (parts.slices[index] == null) {
            parts.slices[index] = Arrays.copyOfRange(frame, header, frame.length);
            parts.received++;
        }
        if (parts.received != total) return null;
        pending.remove(key);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (byte[] slice : parts.slices) out.write(slice, 0, slice.length);
        return out.toByteArray();
    }

    static void split(Queue<byte[]> queue, byte[] data, int maxAttrLen, int pktId) {
        if (data.length <= maxAttrLen) {
            queue.add(data);
            return;
        }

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

}
