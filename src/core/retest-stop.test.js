import test from 'node:test';
import assert from 'node:assert/strict';
import {retestStop} from './retest-stop.js';
import {replayFinalRR} from './final-rr.js';
test('prior candle high/low plus exactly two instrument ticks, independently for each entry',()=>{
 const args={entryPrice:7716.75,entryCandleTime:240,resolution:'2',tickSize:.25,direction:'short',bars:[{time:120,high:7726.75,low:7717.75}]};
 const stop=retestStop(args);assert.equal(stop.stop_price,7727.25);assert.equal(stop.stop_distance,10.5);
 assert.equal(retestStop({...args,entryPrice:7730,direction:'long'}).stop_price,7717.25);
 assert.equal(retestStop({...args,entryPrice:7692.25,bars:[{time:120,high:7701.5,low:7693}]}).stop_price,7702);
 assert.throws(()=>retestStop({...args,bars:[]}),/preceding/);
 assert.throws(()=>retestStop({...args,tickSize:0}),/tick size/);
 assert.throws(()=>retestStop({...args,entryPrice:7730}),/risk side/);
 const t={source_id:'p',direction:'short',rr:6.7,rr_amended:true,stop_evidence:stop,transactions:[{price:7716.75,timestamp:240000},{price:7683.25,timestamp:300000}]};
 const m=replayFinalRR(t,[t]);assert.equal(m.initial_rr,3.19047619);assert.equal(m.final_rr,3.19047619);assert.equal(m.original_native_rr,6.7);
});
