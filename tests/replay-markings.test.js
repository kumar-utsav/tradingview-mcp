import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {snapshotExpression,saveMarks,loadMarks,restoreMarks} from '../src/core/replay-markings.js';

const symbol='CME_MINI:MES1!';
const points=[{time:1788276000,price:7100},{time:1788276600,price:7105}];
const shapes=[
  {name:'horizontal_line',points:points.slice(0,1),properties:{linecolor:'red',text:'PDH',other:1}},
  {name:'rectangle',points,properties:{extendRight:true,fontSize:12,middleLine:{showLine:true}}},
  {name:'horizontal_ray',points:points.slice(0,1),properties:{visible:false}},
  {name:'long_position',points},{name:'trend_line',points}
];
const chart={symbol:()=>symbol,_chartWidget:{id:()=>1},
  getAllShapes:()=>shapes.map(({name},id)=>({name,id})),
  getShapeById:id=>({getPoints:()=>shapes[id].points,getProperties:()=>shapes[id].properties||{}})};
for(const source of ['journal','backtest'])test(source+' markings survive capture, archive and replay', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'markings-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const snapshot=Function('chart','window','return '+snapshotExpression('chart'))(chart,
    {__tradeReplayAnnotationsV1:{['1:'+symbol]:{ids:[4]}}});
  assert.equal(snapshot.marks.length,2);
  assert.deepEqual(snapshot.marks[0].properties,{linecolor:'red',text:'PDH'});
  const plan={symbol,annotation:{source,tradeId:1,trade:{transactions:[{filledTime:'2026-09-02T01:00:00Z'}]}}};
  assert.deepEqual(await loadMarks(plan,dir),[]);
  await saveMarks(source,1,'2026-09-01',snapshot,dir);
  const marks=await loadMarks(plan,dir);
  assert.deepEqual(marks,snapshot.marks);
  await assert.rejects(loadMarks({...plan,symbol:'NASDAQ:QQQ'},dir),/identity/);
  let drawingPoints=points.map(p=>({...p,time:p.time-60})),style={};
  const replay=Function('return '+restoreMarks)();
  const ids=await replay({createMultipointShape:(p,o)=>{
    assert.deepEqual(p,points);assert.ok(o.disableSave && o.overrides.extendRight);return 'zone';
  },getShapeById:()=>({getPoints:()=>drawingPoints,setPoints:p=>{drawingPoints=p;},
    getProperties:()=>style,setProperties:(props,defaults)=>{assert.equal(defaults,false);style=props;}})},marks,[marks[0]]);
  assert.deepEqual(ids,['zone']);
  assert.deepEqual(drawingPoints,points);
  assert.deepEqual(style,snapshot.marks[1].properties);
});
test('failed drawing verification removes only newly made shapes',async()=>{
  const removed=[];
  await assert.rejects(restoreMarks({createShape:()=>1, getShapeById:()=>({getPoints:()=>[],setPoints:()=>{}}),
    removeEntity:id=>removed.push(id)},[{...shapes[0],points:points.slice(0,1)}],[]),/anchors/);
  assert.deepEqual(removed,[1]);
});

test('a horizontal level ignores time but preserves style when deduplicating',async()=>{
  const mark={...shapes[0],properties:{linecolor:'red'}};
  const existing=[{...mark,points:[{time:0,price:mark.points[0].price}],properties:{linecolor:'blue'}}];
  const ids=await restoreMarks({
    createShape:(point,options)=>{
      assert.equal(point.time,123);
      assert.equal(options.overrides.linecolor,'red');
      return 'level';
    },
    getShapeById:()=>({getPoints:()=>mark.points,getProperties:()=>mark.properties}),
  },[mark,mark],existing,123);
  assert.deepEqual(ids,['level']);
});
