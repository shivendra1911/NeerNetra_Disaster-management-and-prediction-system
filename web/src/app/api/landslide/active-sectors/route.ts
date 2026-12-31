import {NextResponse} from 'next/server';
import {loadLandslideState} from '@/lib/sentinelStateStore';
import {sectors,WINDOW,RADIUS} from '@/lib/tremor';

export const dynamic='force-dynamic';
export async function GET(){
  try{
    const state=await loadLandslideState(),now=Date.now();
    const groups=sectors(state.reports,now);
    return NextResponse.json({sectors:groups,server_ms:now,window_ms:WINDOW,radius_m:RADIUS,
      review_count:groups.filter(g=>g.status==='QUORUM_REACHED').length},
      {headers:{'Cache-Control':'no-store'}});
  }catch{
    return NextResponse.json({error:'Tremor storage unavailable'},{status:503});
  }
}
