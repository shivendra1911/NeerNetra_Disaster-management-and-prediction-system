package com.neernetra.disaster;

import java.util.*;

/** Keep this grouping and event-time filter in sync with web/src/lib/tremor.ts. */
final class MotionWindow {
    static final long WINDOW = 60000L;
    static final int RADIUS = 2500;
    static final class Sample {
        final String id;
        final long at;
        final double lat,lng,g;
        final int population;
        final long duration;
        Sample(String id,long at,double lat,double lng,double g,long duration,int population) {
            this.id=id.toLowerCase(Locale.US); this.at=at; this.lat=lat; this.lng=lng;
            this.g=g; this.duration=duration; this.population=population;
        }
        boolean valid(long now) {
            return id.matches("dev_[a-z0-9_-]{4,60}") && !id.equals("dev_0000000000")
                && !id.matches(".*(mock|dummy|synthetic|test_).*")
                && at > now-WINDOW && at<=now+5000 && g>=0.08 && g<=0.45
                && duration>=30000 && duration<=180000 && population>0 && population<=100000
                && Math.abs(lat)<=90 && Math.abs(lng)<=180 && (Math.abs(lat)>=0.001||Math.abs(lng)>=0.001);
        }
    }
    static final class Group {
        final Sample anchor;
        int count, population;
        Group(Sample anchor){this.anchor=anchor;}
        int threshold(){return Math.max(2,(population+2)/3);}
    }
    private final Map<String,Sample> latest=new HashMap<>();
    static double distance(double a,double b,double c,double d){
        double y=Math.toRadians(c-a)/2, x=Math.toRadians(d-b)/2;
        double h=Math.sin(y)*Math.sin(y)+Math.cos(Math.toRadians(a))*Math.cos(Math.toRadians(c))*Math.sin(x)*Math.sin(x);
        return 12742000*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
    }
    synchronized void prune(long now) {latest.values().removeIf(s->!s.valid(now));}
    synchronized Group ingest(Sample sample,long now){
        prune(now);
        Sample old=latest.get(sample.id);
        if(!sample.valid(now)||(old!=null&&old.at>=sample.at)||(old==null&&latest.size()>=2000))return null;
        latest.put(sample.id,sample);
        List<Sample> sorted=new ArrayList<>(latest.values());
        sorted.sort(Comparator.comparingLong((Sample s)->s.at).thenComparing(s->s.id));
        List<Group> groups=new ArrayList<>();
        Group result=null;
        for(Sample s:sorted){
            Group best=null;
            double min=Double.POSITIVE_INFINITY;
            for(Group g:groups){
                double d=distance(s.lat,s.lng,g.anchor.lat,g.anchor.lng);
                if(d<=RADIUS&&d<min){min=d;best=g;}
            }
            if(best==null){best=new Group(s);groups.add(best);}
            best.count++;
            best.population=Math.max(best.count,Math.max(best.population,s.population));
            if(s==sample)result=best;
        }
        return result;
    }
}
