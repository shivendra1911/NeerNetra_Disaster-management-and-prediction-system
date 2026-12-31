package com.neernetra.disaster;

import java.io.*;
import java.nio.file.*;
import java.util.*;

public class DtnDiskTest {
    static void check(boolean ok) {if(!ok)throw new AssertionError();}
    public static void main(String[] args)throws Exception{
        Path dir=Files.createTempDirectory(Path.of(args[0]),"storage-");
        File base=dir.resolve("cache").toFile();
        DtnDisk disk=new DtnDisk(base);
        check(disk.load()==null);
        byte[] a=new byte[420000],b=new byte[420000];
        new Random(42).nextBytes(a);new Random(22).nextBytes(b);
        Files.write(base.toPath(),a);
        disk=new DtnDisk(base);
        check(Arrays.equals(disk.load(),a));
        disk.save(a);disk.save(b);
        check(!base.exists());
        Files.write(dir.resolve("cache.pending"),new byte[23]);
        check(Arrays.equals(new DtnDisk(base).load(),b));
        try(RandomAccessFile f=new RandomAccessFile(disk.slot(2),"rw")) {
            f.seek(145);int val=f.read();f.seek(145);f.write(val^1);
        }
        disk=new DtnDisk(base);
        check(Arrays.equals(disk.load(),a));
        disk.save(b);
        check(Arrays.equals(new DtnDisk(base).load(),b));
        disk.forgetPrevious();
        check(!disk.slot(1).exists());
        Files.write(disk.slot(2).toPath(),new byte[4]);
        try {new DtnDisk(base).load();throw new AssertionError();}catch(IOException expected){}
        Map<String,Integer> sent=Map.of("A",2);
        check(DtnDelivery.accepted(sent,"A",2,2));
        check(!DtnDelivery.accepted(sent,"A",2,3));
        check(!DtnDelivery.accepted(sent,"A",3,3));
        check(!DtnDelivery.accepted(sent,"B",2,2));
        long now=1800000000;
        check(DtnDelivery.current(now-86399,now*1000,0));
        check(!DtnDelivery.current(now-86400,now*1000,0));
        check(!DtnDelivery.current(now+601,now*1000,0));
        check(!DtnDelivery.current(now,now*1000,now*1000));
        check(DtnDelivery.backoff(1)==5000 && DtnDelivery.backoff(30)==60000);
        System.out.println("DTN_STORAGE_AND_ACK_TESTS_PASSED");
    }
}
