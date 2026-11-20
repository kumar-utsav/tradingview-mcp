import test from 'node:test';
import assert from 'node:assert/strict';
import {exitRRRows} from './exit-rr.js';
import {journalEntryMetrics} from './journal-rr-metrics.js';
import {retestStop} from './retest-stop.js';
const lot=(exit,id,quantity=1)=>({entry_order_id:'a',exit_order_id:id,exit_time:1000,exit_price:exit,quantity});
test('FIFO closing lots preserve separate same-time fills and unweighted signed RR',()=>{
 const args={entrySourceId:'a',positionSourceId:'p',entryIndex:1,entryPrice:100,stopDistance:2,direction:'long',quantity:4,lots:[lot(104,'x',2),lot(100,'y'),lot(98,'z')]};
 const rows=exitRRRows(args);assert.deepEqual(rows.map(r=>r.rr),[2,0,-1]);assert.equal(rows.reduce((n,r)=>n+r.quantity,0),4);assert.equal(new Set(rows.map(r=>r.id)).size,3);
 assert.equal(exitRRRows({...args,direction:'short'}).at(-1).rr,1);
 assert.throws(()=>exitRRRows({...args,quantity:5}),/reconcile/);
 assert.throws(()=>exitRRRows({...args,lots:[{...lot(104,'x'),exit_order_id:null}]}),/identity/);
});
test('option exit RR retains premium fill price and separate frozen underlying price',()=>{
 const rows=exitRRRows({entrySourceId:'a',positionSourceId:'p',entryPrice:100,stopDistance:2,direction:'long',quantity:1,lots:[{entry_transaction_index:0,exit_transaction_index:1,exit_time:'2026-10-01T14:00:00Z',exit_price:1.25,quantity:1}],priceBasis:'underlying_exit_candle_close',exitCandles:[{filled_time:'2026-10-01T14:00:00Z',time:1790863200,close:104}]});
 assert.equal(rows[0].price,1.25);assert.equal(rows[0].rr_exit_price,104);assert.equal(rows[0].rr,2);
});
test('whole-trade journal metrics need no per-entry screenshot and use each entry risk',()=>{
 const time='2026-10-01T14:00:00Z',end='2026-10-01T14:02:00Z',entry={entry_key:'a',episode:1,entry_index:1,quantity:1,transactions:[{instrumentType:'FUTURES'},{price:104,filledTime:end}],matched_lots:[{entry_transaction_index:0,exit_transaction_index:2,exit_time:end,exit_price:104,quantity:1}]};
 const stop=retestStop({entryPrice:100,entryCandleTime:Date.parse(time)/1000,resolution:2,tickSize:.25,direction:'long',bars:[{time:Date.parse(time)/1000-120,high:101,low:98.5}]});
 const input={stop_evidence:stop,chart_annotations:{position_entry_price:100,position_start_candle_time:Date.parse(time)/1000,resolution:'2',position_tick_size:.25,position_tool:'long_position',stop_distance:2}};
 const m=journalEntryMetrics(entry,{journal_id:1,entries:[entry]},input);assert.equal(m.initial_rr,2);assert.equal(m.exit_rr[0].rr,2);assert.equal(m.exit_rr.length,1);
});
