const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const code = fs.readFileSync(path.join(__dirname, '../../mobile/src/services/walkingGraph.ts'), 'utf8');
const exp = {};
new Function('exports', ts.transpileModule(code, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText)(exp);
const {walk, buildNetwork, buildDemGrid, findHighGround, sampleElevation} = exp;

const pt = (x, y = 0) => ({lat: 26.24 + y / 1000, lng: 81.23 + x / 1000});

// 1. Direct path goes through a tunnel/underpass; longer upper road avoids it.
const elements = [
  {type: 'node', id: 1, lat: pt(0, 0).lat, lon: pt(0, 0).lng},
  {type: 'node', id: 2, lat: pt(4, 0).lat, lon: pt(4, 0).lng},
  {type: 'node', id: 3, lat: pt(0, 2).lat, lon: pt(0, 2).lng},
  {type: 'node', id: 4, lat: pt(4, 2).lat, lon: pt(4, 2).lng},
  {type: 'node', id: 5, lat: pt(4, 3).lat, lon: pt(4, 3).lng, tags: {emergency: 'assembly_point', name: 'Hill School'}},
  {type: 'way', nodes: [1, 2], tags: {highway: 'secondary', tunnel: 'yes', layer: '-1'}},
  {type: 'way', nodes: [1, 3, 4, 2], tags: {highway: 'residential'}},
  {type: 'way', nodes: [4, 5], tags: {highway: 'footway'}},
];
const net = buildNetwork(pt(2, 1), {elements});

const dry = walk(net, pt(0, 0), pt(4, 0), [], {scenario: 'dry'});
assert.equal(dry.line.length, 2, 'Dry mode should use direct link');

const flood = walk(net, pt(0, 0), pt(4, 0), [], {scenario: 'flood'});
assert(flood.line.length >= 4, 'Flood mode must detour around underpass');
assert(flood.fastestLine && flood.fastestLine.length === 2, 'Flood mode must return shortest risky comparison line');
assert(flood.avoidedCount >= 1, 'Must report avoided flooded segment');

// 2. Rain mode also penalizes/blocks underpass vs dry detour
const rain = walk(net, pt(0, 0), pt(4, 0), [], {scenario: 'rain'});
assert(rain.line.length >= 4, 'Rain mode should route out of underpass');

// 3. DEM interpolation & High Ground finder picks Hill School (+higher elevation)
const vals = [];
for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) vals.push(100 + r * 3); // rises north
const dem = buildDemGrid(26.23, 26.25, 81.22, 81.24, 9, 9, vals, 12);
assert(sampleElevation(dem, pt(0, 3)) > sampleElevation(dem, pt(0, 0)), 'DEM bilinear height rises north');

const hg = findHighGround(net, pt(0, 0), [], dem, 'flood');
assert(hg && hg.label === 'Hill School' && hg.gainM > 0, 'findHighGround must pick elevated shelter');

// 4. Bridge across river stays passable while bank path floods
const rNet = buildNetwork(pt(1, 0), {
  elements: [
    {type: 'node', id: 1, lat: pt(0, 0).lat, lon: pt(0, 0).lng},
    {type: 'node', id: 2, lat: pt(2, 0).lat, lon: pt(2, 0).lng},
    {type: 'node', id: 10, lat: pt(1, -1).lat, lon: pt(1, -1).lng},
    {type: 'node', id: 11, lat: pt(1, 1).lat, lon: pt(1, 1).lng},
    {type: 'way', nodes: [10, 11], tags: {waterway: 'river'}},
    {type: 'way', nodes: [1, 2], tags: {highway: 'secondary', bridge: 'yes'}},
  ],
});
const br = walk(rNet, pt(0, 0), pt(2, 0), [], {scenario: 'flood'});
assert.equal(br.line.length, 2, 'Bridge must stay passable over river');

// 5. Riverbank flat road floods without bridge -> blocked!
const bankNet = buildNetwork(pt(1, 0), {
  elements: [
    {type: 'node', id: 1, lat: pt(0, 0).lat, lon: pt(0, 0).lng},
    {type: 'node', id: 2, lat: pt(2, 0).lat, lon: pt(2, 0).lng},
    {type: 'node', id: 10, lat: pt(1, -1).lat, lon: pt(1, -1).lng},
    {type: 'node', id: 11, lat: pt(1, 1).lat, lon: pt(1, 1).lng},
    {type: 'way', nodes: [10, 11], tags: {waterway: 'river'}},
    {type: 'way', nodes: [1, 2], tags: {highway: 'footway'}},
  ],
});
const bk = walk(bankNet, pt(0, 0), pt(2, 0), [], {scenario: 'flood'});
assert.equal(bk.line.length, 0, 'Unbridged river crossing at flood stage 0.75m must be blocked');

// 6. Real-world snap tolerance (120m off-road works, 300m fails)
const offRoadOk = walk(net, pt(0, -1.0), pt(4, 0), [], {scenario: 'dry'});
assert(offRoadOk.line.length >= 2, '111m indoor/park offset should still route cleanly');
const offRoadFail = walk(net, pt(0, -3.0), pt(4, 0), [], {scenario: 'dry'});
assert.equal(offRoadFail.line.length, 0, '330m away should refuse to draw fake straight line');

console.log('FLOOD_PHYSICS_TESTS_PASSED', {
  dryM: dry.distanceM,
  floodM: flood.distanceM,
  rainM: rain.distanceM,
  avoided: flood.avoidedCount,
  highGround: hg,
});
