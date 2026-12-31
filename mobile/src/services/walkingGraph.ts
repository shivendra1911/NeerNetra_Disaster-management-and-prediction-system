// Coordinates are WGS84. Preserve topology by OSM node ID, never by visual intersections.
export interface Point {lat:number; lng:number}
type Tags=Record<string,string>;
type ElementOSM = {type:string; id:number; tags?:Tags; nodes?:number[]; lat?:number; lon?:number};
export interface Network {
  at:number; center:Point; nodes:Record<number,Point>;
  edges:[number,number,number][]; assembly:Point[];
}
export const valid=(p?:Point|null):p is Point=>!!p && Number.isFinite(p.lat)&&Number.isFinite(p.lng)
  && Math.abs(p.lat)<=90 && Math.abs(p.lng)<=180 && (p.lat!==0||p.lng!==0);
const rad=Math.PI/180;
export function metres(a:Point,b:Point) {
  return 111195*Math.hypot(a.lat-b.lat,(a.lng-b.lng)*Math.cos((a.lat+b.lat)*rad/2));
}
function allowed(t:Tags){
  if(t.ford && t.ford!=='no' || t.construction || t['foot:conditional'] || t['access:conditional']) return false;
  if(t.barrier && !['no','entrance','kerb','bollard','cycle_barrier'].includes(t.barrier)) return false;
  const foot=t.foot||t.access;
  return (!foot || /^(yes|designated|permissive|official|public)$/.test(foot))
    && (t.highway!=='cycleway'||['yes','designated'].includes(t.foot));
}
export function buildNetwork(center:Point,data:{elements:ElementOSM[];remark?:string}):Network {
  if(data.remark||!Array.isArray(data.elements)||data.elements.length>100000) throw Error('Incomplete or oversized street download');
  const nodes:Record<number,Point>={}, assembly:Point[]=[],edges:Network['edges']=[];
  for(const n of data.elements){
    const p={lat:n.lat!,lng:n.lon!};
    if(n.type!=='node'||!valid(p)||!allowed(n.tags||{})||metres(p,center)>1550) continue;
    nodes[n.id]=p;
    if(n.tags?.emergency==='assembly_point') assembly.push(p);
  }
  for(const way of data.elements){
    const t=way.tags||{}, ids=way.nodes;
    if(way.type!=='way'||!ids||!allowed(t)||t.area==='yes'||
      !/^(residential|unclassified|living_street|tertiary|secondary|footway|path|pedestrian|service|steps|track|cycleway)$/.test(t.highway))continue;
    const dir=t['oneway:foot'];
    if(dir && !['yes','1','no','0','-1'].includes(dir))continue;
    for(let i=1;i<ids.length;i++){
      const a=ids[i-1],b=ids[i];
      if(!nodes[a]||!nodes[b]||a===b)continue;
      edges.push([a,b,dir==='-1'?-1:dir==='yes'||dir==='1'?1:0]);
    }
  }
  if(!edges.length)throw Error('No eligible walking links returned');
  return {center,at:Date.now(),nodes,edges,assembly};
}

function project(p:Point,a:Point,b:Point) {
  const k=Math.cos(p.lat*rad),x=(b.lng-a.lng)*k,y=b.lat-a.lat;
  const f=Math.min(1,Math.max(0,((p.lng-a.lng)*k*x+(p.lat-a.lat)*y)/(x*x+y*y||1)));
  const q={lat:a.lat+f*(b.lat-a.lat),lng:a.lng+f*(b.lng-a.lng)};
  return {f,q,d:metres(p,q)};
}
type Snap=ReturnType<typeof project>&{i:number};
export function walk(net:Network,start:Point,end:Point,blocks:Point[]):{line:Point[];message:string}{
  const fail=(message:string)=>({line:[],message});
  if(!valid(start)||!valid(end))return fail('Missing position');
  if(blocks.some(p=>metres(p,start)<=50||metres(p,end)<=50))return fail('Endpoint inside an exclusion');
  const {nodes,edges}=net;
  function snap(p:Point){
    let best:Snap|undefined;
    for(let i=0;i<edges.length;i++){
      const [a,b]=edges[i],q=project(p,nodes[a],nodes[b]);
      if(!best||q.d<best.d)best={i,...q};
    }
    return best;
  }
  const first=snap(start),last=snap(end);
  if(!first||!last||Math.max(first.d,last.d)>50)return fail('No mapped walking link within 50 m of both endpoints');
  const pts:Record<number,Point>={...nodes,[-1]:first.q,[-2]:last.q};
  const adj=new Map<number,number[]>();
  function add(a:number,b:number) { if(!adj.has(a))adj.set(a,[]);adj.get(a)!.push(b); }
  edges.forEach(([a,b,dir],i)=>{
    const cuts=[[0,a],[1,b]];
    if(first.i===i)cuts.push([first.f,-1]);
    if(last.i===i)cuts.push([last.f,-2]);
    cuts.sort((x,y)=>x[0]-y[0]);
    for(let j=1;j<cuts.length;j++){
      const u=cuts[j-1][1],v=cuts[j][1];
      if(blocks.some(p=>project(p,pts[u],pts[v]).d<=50)) continue;
      const same=cuts[j-1][0]===cuts[j][0];
      if(dir>=0||same)add(u,v);
      if(dir<=0||same)add(v,u);
    }
  });
  // Dijkstra with a binary min-heap. No connecting lines across unmapped ground.
  const heap=[[-1,0]],cost=new Map([[-1,0]]),parent=new Map<number,number>();
  while(heap.length){
    const [u,d]=heap[0],tail=heap.pop()!;
    if(heap.length){
      let i=0;
      while(i*2+1<heap.length){
        let child=i*2+1;
        if(child+1<heap.length&&heap[child+1][1]<heap[child][1])child++;
        if(tail[1]<=heap[child][1])break;
        heap[i]=heap[child];i=child;
      }
      heap[i]=tail;
    }
    if(d!==cost.get(u))continue;
    if(u===-2){
      const line=[pts[-2]];
      for(let k=-2;k!==-1;){k=parent.get(k)!;line.push(pts[k]);}
      return {line:line.reverse().filter((p,i,arr)=>!i||metres(p,arr[i-1])>0.001),message:Math.round(d)+' m mapped walk. Unmapped gaps at ends '+Math.ceil(first.d)+' m / '+Math.ceil(last.d)+' m.'};
    }
    for(const v of adj.get(u)||[]){
      const next=d+metres(pts[u],pts[v]);
      if(next>=(cost.get(v)??Infinity))continue;
      cost.set(v,next);parent.set(v,u);
      let i=heap.length;
      while(i>0&&heap[(i-1)>>1][1]>next){heap[i]=heap[(i-1)>>1];i=(i-1)>>1;}
      heap[i]=[v,next];
    }
  }
  return fail('No connected walking route around these exclusions');
}
