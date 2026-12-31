package com.neernetra.disaster;

import java.io.*;
import java.util.zip.CRC32;

/** Rotating, generation-numbered Android private files. Never overwrite the last valid commit. */
final class DtnDisk {
    private static final int MAGIC=0x4e4e4432;
    private static final int MAX=16*1024*1024;
    private final File base;
    private long generation;
    private boolean opened;
    DtnDisk(File base){this.base=base;}
    File slot(long n){return new File(base.getPath()+"."+(n&1));}
    private static final class Snapshot {
        final long gen; final byte[] data;
        Snapshot(long gen,byte[] data){this.gen=gen;this.data=data;}
    }
    private static long checksum(long gen,byte[] data){
        CRC32 crc=new CRC32();
        for(int shift=0;shift<64;shift+=8)crc.update((int)(gen>>>shift)&255);
        crc.update(data);return crc.getValue();
    }
    private Snapshot read(File f){
        if(!f.isFile())return null;
        try(DataInputStream input=new DataInputStream(new BufferedInputStream(new FileInputStream(f)))){
            if(input.readInt()!=MAGIC)return null;
            long gen=input.readLong();
            int size=input.readInt();
            if(gen<=0||size<=0||size>MAX||f.length()!=size+24L)return null;
            byte[] bytes=new byte[size];
            input.readFully(bytes);
            return input.readLong()==checksum(gen,bytes)?new Snapshot(gen,bytes):null;
        }catch(IOException ignored){return null;}
    }
    synchronized byte[] load() throws IOException {
        Snapshot a=read(slot(0)),b=read(slot(1));
        Snapshot s=a==null?b:b==null||a.gen>b.gen?a:b;
        if(s!=null){generation=s.gen;opened=true;return s.data;}
        // Legacy single-file JSON is migrated by the manager on the next successful commit.
        if(base.isFile()&&base.length()>0&&base.length()<=MAX){
            byte[] bytes=new byte[(int)base.length()];
            try(DataInputStream in=new DataInputStream(new FileInputStream(base))){in.readFully(bytes);}
            opened=true;return bytes;
        }
        if(slot(0).exists()||slot(1).exists()||base.exists())throw new IOException("No readable cache generation");
        opened=true;return null;
    }
    synchronized void save(byte[] bytes)throws IOException{
        if(!opened)load();
        if(bytes.length==0||bytes.length>MAX)throw new IOException("Cache size limit");
        long next=generation+1;
        File dst=slot(next), tmp=new File(base.getPath()+".pending");
        try(FileOutputStream stream=new FileOutputStream(tmp);
            DataOutputStream out=new DataOutputStream(new BufferedOutputStream(stream))){
            out.writeInt(MAGIC);out.writeLong(next);out.writeInt(bytes.length);
            out.write(bytes);out.writeLong(checksum(next,bytes));out.flush();
            stream.getFD().sync();
        }
        // The alternate generation is always recoverable, including on filesystems
        // where rename cannot replace an existing path.
        if(dst.exists()&&!dst.delete())throw new IOException("Cannot rotate cache");
        if(!tmp.renameTo(dst))throw new IOException("Cannot commit cache");
        generation=next;
        if(base.isFile())base.delete();
    }
    synchronized void forgetPrevious(){
        if(generation>0)slot(generation-1).delete();
    }
}
