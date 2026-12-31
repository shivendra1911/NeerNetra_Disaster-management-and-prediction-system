// Only test fixtures live here. The APK does not package this file.
const ts = require('typescript'), fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const code=fs.readFileSync(path.join(__dirname,'../../mobile/src/services/walkingGraph.ts'),'utf8');
const exp={};
new Function('exports',ts.transpileModule(code,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(exp);
const {walk,buildNetwork}=exp;
const point=(x,y=0)=>({lat:25+y/1000,lng:75+x/1000});
const nodes=[[0,0],[3,0],[3,2],[0,2],[5,0],[6,0]].map(([x,y],i)=>({type:'node',id:i+1,lat:point(x,y).lat,lon:point(x,y).lng}));
const way=(ids,tags={})=>({type:'way',nodes:ids,tags:{highway:'footway',...tags}});
const graph=(...ways)=>buildNetwork(point(0),{elements:[...nodes,...ways]});
const net=graph(way([1,2]),way([1,4,3,2]),way([2,5],{access:'private'}),way([5,6]));
assert.equal(walk(net,point(0),point(3),[]).line.length,2);
assert(walk(net,point(0),point(3),[point(1.5)]).line.some(p=>p.lat>25.001));
assert.equal(walk(net,point(0),point(3),[point(1.5),point(1.5,2)]).line.length,0);
assert.equal(walk(net,point(0),point(5),[]).line.length,0);
assert.equal(walk(net,point(-3),point(3),[]).line.length,0);
assert.equal(walk(net,point(1),point(2),[]).line.length,2);
const one=graph(way([1,2],{'oneway:foot':'yes'}));
assert.equal(walk(one,point(3),point(0),[]).line.length,0);
assert.equal(walk(one,point(0),point(3),[]).line.length,2);
assert.throws(()=>graph(way([1,2],{foot:'no'})));
assert.throws(()=>graph(way([1,2],{ford:'yes'})));
assert.throws(()=>graph(way([1,2],{highway:'motorway'})));
console.log('WALKING_GRAPH_TESTS_PASSED');
if(process.argv[2]){
  const center={lat:51.505,lng:-0.09};
  const data=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
  const n=buildNetwork(center,data);
  const result=walk(n,{lat:51.5055,lng:-0.09},{lat:51.5063,lng:-0.0823},[]);
  console.log('Public OSM extract',n.edges.length,'links,',result.line.length,'path points,',result.message);
  assert(result.line.length>2);
}
