import {exitRRRows,signedRR} from './exit-rr.js';
// Initial RR is native tool evidence; Final RR is a signed move, not realized R.
export function finalRR({initialRR,entryPrice,stopDistance,direction,finalExitPrice,finalExitTime,positionSourceId,source='best_execution_exit_over_display_stop'}) {
  if (![initialRR,entryPrice,stopDistance,finalExitPrice].every(Number.isFinite)||stopDistance<=0||!['long','short'].includes(direction)||!finalExitTime) throw Error('Verified entry, stop distance and final position exit required');
  return {version:1,initial_rr:initialRR,final_rr:Number(((finalExitPrice-entryPrice)*(direction==='long'?1:-1)/stopDistance).toFixed(8)),entry_price:entryPrice,stop_distance:stopDistance,final_exit_price:finalExitPrice,final_exit_time:finalExitTime,position_source_id:positionSourceId,source,historical_initial_risk_verified:false};
}
export function bestExit(exits,direction) {
  if(!exits.length||!['long','short'].includes(direction)||exits.some(f=>!Number.isFinite(f.price)))throw Error('Verified closing fills required');
  return exits.reduce((best,f)=>(direction==='long'?f.price>best.price:f.price<best.price)?f:best);
}
export function replayFinalRR(trade,entries) {
  const related=entries.filter(t=>(t.position_source_id||t.source_id)===(trade.position_source_id||trade.source_id)).sort((a,b)=>(a.entry_index??a.transactions[0].timestamp)-(b.entry_index??b.transactions[0].timestamp));
  const index=related.findIndex(t=>t.source_id===trade.source_id);
  if(index<0)throw Error('Entry missing from position');
  const candidates=related.slice(index).flatMap(t=>t.transactions.slice(1).filter(f=>!['entry','add'].includes(f.action)));
  const best=bestExit(candidates,trade.direction);
  const stop=trade.stop_evidence||trade.chart_annotations?.stop_evidence;
  const ownBest=bestExit(trade.transactions.slice(1).filter(f=>!['entry','add'].includes(f.action)),trade.direction);
  const initial=trade.rr_amended&&stop?Number(((ownBest.price-trade.transactions[0].price)*(trade.direction==='long'?1:-1)/stop.stop_distance).toFixed(8)):trade.rr;
  const result=finalRR({initialRR:initial,entryPrice:trade.transactions[0].price,stopDistance:stop?.stop_distance||trade.chart_annotations?.stop_distance||trade.drawing?.current_stop_distance,direction:trade.direction,finalExitPrice:best.price,finalExitTime:best.timestamp,positionSourceId:trade.position_source_id||trade.source_id});
  if(trade.matched_lots){result.exit_rr=exitRRRows({lots:trade.matched_lots,entrySourceId:trade.source_id,positionSourceId:trade.position_source_id||trade.source_id,entryIndex:trade.entry_index,entryPrice:result.entry_price,stopPrice:stop?.stop_price,stopDistance:result.stop_distance,direction:trade.direction,quantity:trade.entered_quantity});result.initial_rr=Math.max(...result.exit_rr.map(r=>r.rr));result.initial_rr_source=trade.rr_amended?'calculated_stop_policy_amendment':'execution_fills_over_retest_stop';}
  if(trade.position_rr)result.native_rr_evidence=trade.position_rr;
  return stop?{...result,stop_evidence:stop,...(trade.rr_amended?{initial_rr_source:'calculated_stop_policy_amendment',original_native_rr:trade.rr,...(trade.position_rr?{original_native_rr_evidence:trade.position_rr}:{})}:{} )}:result;
}
