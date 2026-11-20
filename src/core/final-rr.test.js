import test from 'node:test';
import assert from 'node:assert/strict';
import {finalRR,replayFinalRR} from './final-rr.js';
test('each earlier entry uses its own and later adds’ best actual exit, using its own risk',()=>{
 const entries=[100,102,104,106,108].map((price,i)=>({source_id:String(i),position_source_id:'p',direction:'long',rr:2,drawing:{current_stop_distance:i+1},transactions:[{price,timestamp:i+1},{price:price+2,timestamp:10+i}]}));
 assert.deepEqual(entries.map(t=>replayFinalRR(t,entries).final_rr),[10,4,2,1,.4]);
});
test('signed short move preserves initial native RR and zero',()=>{
 const args={initialRR:6.7,entryPrice:7716.75,stopDistance:5,direction:'short',finalExitPrice:7697.25,finalExitTime:1};
 assert.equal(finalRR(args).final_rr,3.9);
 assert.equal(finalRR({...args,entryPrice:7692.25}).final_rr,-1);
 assert.equal(finalRR({...args,finalExitPrice:7716.75}).final_rr,0);
 assert.throws(()=>finalRR({...args,stopDistance:0}));
});

test('shorts choose the best exit, exclude earlier entries and later flat positions',()=>{
 const entries=[{source_id:'a',position_source_id:'p',entry_index:1,direction:'short',rr:6.7,drawing:{current_stop_distance:5},transactions:[{price:7716.75,timestamp:1},{price:7680,timestamp:3},{price:7697.25,timestamp:9}]},{source_id:'b',position_source_id:'p',entry_index:2,direction:'short',rr:1.8,drawing:{current_stop_distance:5},transactions:[{price:7692.25,timestamp:4},{price:7683.25,timestamp:6},{price:7697.25,timestamp:9}]},{source_id:'c',position_source_id:'new',direction:'short',rr:1,drawing:{current_stop_distance:5},transactions:[{price:7690,timestamp:10},{price:7600,timestamp:11}]}];
 assert.equal(replayFinalRR(entries[0],entries).final_rr,7.35);
 assert.equal(replayFinalRR(entries[1],entries).final_rr,1.8);
 entries[0].transactions[1].price=7683.25;
 assert.equal(replayFinalRR(entries[0],entries).final_rr,6.7);
});
