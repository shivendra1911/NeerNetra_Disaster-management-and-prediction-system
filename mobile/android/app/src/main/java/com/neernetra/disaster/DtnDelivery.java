package com.neernetra.disaster;

import java.util.Map;

/** No radio hint, outdated response or unsubmitted ID can retire work locally. */
final class DtnDelivery {
    static boolean accepted(Map<String,Integer> submitted,String id,int returnedSeq,int currentSeq){
        Integer sent=submitted.get(id);
        return sent!=null&&sent>0&&sent==returnedSeq&&returnedSeq==currentSeq;
    }
    static boolean current(long ts,long nowMs,long clearMs){
        return ts>0 && ts>clearMs/1000L && ts>nowMs/1000L-86400 && ts<=nowMs/1000L+600;
    }
    static long backoff(int failures){
        return Math.min(60000L,5000L*(1L<<Math.min(4,Math.max(0,failures-1))));
    }
}
