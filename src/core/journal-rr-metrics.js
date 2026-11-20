import {isDeepStrictEqual as equal} from 'node:util';
import {retestStop} from './retest-stop.js';
import {exitRRRows,signedRR} from './exit-rr.js';
export function journalEntryMetrics(entry,ledger,input) {
 const a=input.chart_annotations,direction=a.position_tool==='short_position'?'short':'long',futures=entry.transactions.some(t=>t.instrumentType==='FUTURES');
 const stop=retestStop({entryPrice:a.position_entry_price,entryCandleTime:a.position_start_candle_time,resolution:a.resolution,tickSize:a.position_tick_size,direction,bars:[input.stop_evidence?.retest_candle]});
 if(!equal(stop,input.stop_evidence)||stop.stop_distance!==a.stop_distance)throw Error('Retest stop evidence mismatch');
 const position='journal:'+ledger.journal_id+':episode:'+entry.episode;
 const own=exitRRRows({lots:entry.matched_lots,entrySourceId:entry.entry_key,positionSourceId:position,entryIndex:entry.entry_index,entryPrice:stop.entry_price,stopPrice:stop.stop_price,stopDistance:stop.stop_distance,direction,quantity:entry.quantity,priceBasis:futures?'execution_fills':'underlying_exit_candle_close',exitCandles:input.exit_candles});
 const candidates=ledger.entries.filter(e=>e.episode===entry.episode&&e.entry_index>=entry.entry_index).flatMap(e=>e.transactions.slice(1)).map(f=>{
  const time=Date.parse(f.filledTime),c=input.exit_candles?.find(c=>Date.parse(c.filled_time)===time);
  if(!futures&&(!c||c.time!==Math.floor(time/1000/(Number(a.resolution)*60))*Number(a.resolution)*60||!Number.isFinite(c.close)))throw Error('Frozen actual exit candle required');
  return {price:futures?f.price:c.close,time};
 });
 const best=candidates.reduce((b,f)=>signedRR(stop.entry_price,f.price,stop.stop_distance,direction)>signedRR(stop.entry_price,b.price,stop.stop_distance,direction)?f:b);
 return {version:2,initial_rr:Math.max(...own.map(r=>r.rr)),initial_rr_source:futures?'execution_fills_over_retest_stop':'underlying_exit_candle_closes_over_retest_stop',final_rr:signedRR(stop.entry_price,best.price,stop.stop_distance,direction),entry_price:stop.entry_price,stop_distance:stop.stop_distance,final_exit_price:best.price,final_exit_time:best.time,position_source_id:position,source:futures?'best_execution_exit_over_display_stop':'underlying_best_execution_exit_candle_close_over_display_stop',historical_initial_risk_verified:false,stop_evidence:stop,exit_rr:own};
}
