package com.neernetra.disaster;

import java.util.*;
import java.nio.charset.StandardCharsets;

// JDK 17. Exercises the production protocol over deterministic in-process links.
// This models delivery, not airtime, distance, Android scheduling or RF loss.
public final class BleRouteTest {
    private static void require(boolean ok) { if (!ok) throw new AssertionError(); }

    private static final class Net {
        final BleRouteCheck[] nodes;
        final BleFrames[] receivers;
        final Queue<Runnable> queue = new ArrayDeque<>();
        final int width, mtu;
        int sent, cut = -1;
        String result;
        Net(int count, int width, int mtu) {
            nodes = new BleRouteCheck[count];
            receivers = new BleFrames[count];
            Arrays.setAll(nodes, i -> new BleRouteCheck());
            Arrays.setAll(receivers, i -> new BleFrames());
            this.width = width;
            this.mtu = mtu;
        }
        String id(int i) { return "dev_" + i; }
        BleRouteCheck.Radio radio(int i) {
            return (frame, exclude) -> {
                int links = 0;
                for (int j = 0; j < nodes.length; j++) {
                    if (j == cut || j == i || id(j).equals(exclude)) continue;
                    // Negative width means a ring with that many neighbors on either side.
                    int gap = Math.abs(i-j);
                    if (width < 0 ? Math.min(gap, nodes.length-gap) > -width : width == 1 ? Math.abs(i-j) != 1 :
                        Math.abs(i%width-j%width)+Math.abs(i/width-j/width) != 1) continue;
                    int dest = j;
                    Queue<byte[]> wire = new ArrayDeque<>();
                    BleFrames.split(wire, frame.getBytes(StandardCharsets.UTF_8), Math.min(509, mtu-3), sent++ & 255);
                    queue.add(() -> {
                        for (byte[] slice : wire) {
                            require(slice.length <= mtu - 3);
                            byte[] data = receivers[dest].accept(id(i), slice, 100);
                            if (data != null) {
                                String decoded = new String(data, StandardCharsets.UTF_8);
                                require(frame.equals(decoded));
                                for (int dup = 0; dup < 2; dup++)
                                    nodes[dest].receive(id(dest), id(i), decoded, 100, radio(dest));
                            }
                        }
                    });
                    links++;
                }
                return links;
            };
        }
        void check(int dest, int expected) {
            String nonce = nodes[0].start(id(0), id(dest), 0, radio(0), (text, elapsed) -> result = text);
            while (!queue.isEmpty()) {
                require(sent <= Math.max(8, -4 * width) * nodes.length);
                queue.remove().run();
            }
            nodes[0].timeout(nonce);
            if (expected == 0) require(result.startsWith("No reply"));
            else require(result.contains("Out (" + expected + " hops)") && result.contains("Back (" + expected + " hops)"));
            System.out.println(nodes.length + " nodes, ATT MTU " + mtu + ", expected hops " + expected
                + ", directed transmissions " + sent + ", " + (expected == 0 ? "timeout" : "reply"));
        }
    }
    public static void main(String[] args) {
        for (int mtu : new int[]{23, 185, 247, 517}) {
            for (int len : new int[]{19, 20, 21, 950, 4080, 4081, 14000, 65535}) {
                byte[] data = new byte[len];
                new Random(len).nextBytes(data);
                data[0] = '{';
                Queue<byte[]> wire = new ArrayDeque<>();
                BleFrames.split(wire, data, Math.min(509,mtu-3), 255);
                BleFrames rx = new BleFrames();
                List<byte[]> reversed = new ArrayList<>(wire);
                Collections.reverse(reversed);
                byte[] out = null;
                for (byte[] slice : reversed) {
                    require(slice.length <= mtu - 3);
                    out = rx.accept("a", slice, 10);
                    if (out == null) require(rx.accept("a", slice, 11) == null);
                }
                require(Arrays.equals(data, out));
            }
            new Net(10,1,mtu).check(7,7);
            for (int type : new int[]{2,6,7,8,9,10,11}) {
                require(MeshDestination.addressed(type));
                require(MeshDestination.select("phone_3","phone_8",type).isEmpty());
                require(MeshDestination.select("","",type).isEmpty());
                String d = MeshDestination.select("phone_8","phone_8",type);
                for (int n=1;n<=10;n++) require(MeshDestination.local(d,"phone_"+n) == (n==8));
                require(!MeshDestination.local(d,"phone_80"));
                if (type!=2) require(MeshDestination.select("BROADCAST","",type).isEmpty());
            }
            new Net(3,1,mtu).check(2,2);
            new Net(14,1,mtu).check(13,13);
            new Net(33,1,mtu).check(32,32);
        }
        long now=1800000000000L;
        MotionWindow win=new MotionWindow();
        for(int i=1;i<=4;i++){
            MotionWindow.Sample sample=new MotionWindow.Sample("dev_abcde"+i,now-2000+i,27.001+i*0.001,77,0.12,30000,10);
            MotionWindow.Group group=win.ingest(sample,now);
            require(group.threshold()==4 && group.count==i);
            require(win.ingest(sample,now)==null);
        }
        require(win.ingest(new MotionWindow.Sample("dev_abcde5",now,29,77,0.12,30000,10),now).count==1);
        require(win.ingest(new MotionWindow.Sample("dev_abcde6",now-60000,27,77,0.12,30000,10),now)==null);
        require(win.ingest(new MotionWindow.Sample("dev_abcde7",now+60000,27,77,0.12,30000,10),now+60000).count==1);
        System.out.println("OFFLINE_MOTION_ANDROID_TESTS_PASSED");
        Net broken = new Net(14,1,23);
        broken.cut = 7;
        broken.check(13,0);
        new Net(34,1,23).check(33,0);
        new Net(500,25,185).check(12+10*25,22);
        new Net(500,-1,185).check(250,0);
        new Net(500,-8,185).check(250,32);
        System.out.println("BLE_PROTOCOL_TESTS_PASSED");
    }
}
