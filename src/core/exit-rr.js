export const signedRR=(entry,exit,risk,direction)=>Number(((exit-entry)*(direction==='long'?1:-1)/risk).toFixed(8));
export function exitRRRows({lots,entrySourceId,positionSourceId,entryIndex,entryPrice,stopPrice,stopDistance,direction,quantity,priceBasis='execution_fills',exitCandles}) {
 if(!Array.isArray(lots)||!lots.length||!entrySourceId||!positionSourceId||!['long','short'].includes(direction)||![entryPrice,stopDistance].every(Number.isFinite)||stopDistance<=0)throw Error('Matched exits and verified entry risk required');
 const rows=lots.map((lot,index)=>{
  const entryId=lot.entry_order_id??lot.entry_transaction_index,exitId=lot.exit_order_id??lot.exit_transaction_index,time=typeof lot.exit_time==='number'?lot.exit_time:Date.parse(lot.exit_time);
  if(entryId==null||exitId==null||![lot.exit_price,lot.quantity,time].every(Number.isFinite)||lot.quantity<=0)throw Error('Immutable fill identity, price, time and allocated quantity required');
  const candle=priceBasis==='execution_fills'?null:exitCandles?.find(c=>c.filled_time===lot.exit_time||Date.parse(c.filled_time)===time);
  if(priceBasis!=='execution_fills'&&(!candle||!Number.isFinite(candle.close)))throw Error('Frozen underlying exit candle required');
  const exitPrice=candle?candle.close:lot.exit_price;
  return {id:JSON.stringify([entrySourceId,entryId,exitId,index]),entry_source_id:entrySourceId,position_source_id:positionSourceId,entry_index:entryIndex??1,entry_fill_id:entryId,exit_fill_id:exitId,exit_time:time,side:direction==='long'?'SELL':'BUY',price:lot.exit_price,quantity:lot.quantity,entry_price:entryPrice,stop_price:stopPrice??Number((entryPrice+(direction==='short'?stopDistance:-stopDistance)).toFixed(8)),stop_distance:stopDistance,rr:signedRR(entryPrice,exitPrice,stopDistance,direction),rr_exit_price:exitPrice,price_basis:priceBasis,source:candle?'underlying_exit_candle_close_over_retest_stop':'execution_fill_over_retest_stop',...(candle?{underlying_candle_time:candle.time,underlying_close:candle.close}:{})};
 }).sort((a,b)=>a.exit_time-b.exit_time);
 if(!Number.isFinite(quantity)||Math.abs(rows.reduce((n,r)=>n+r.quantity,0)-quantity)>1e-8)throw Error('Exit quantities do not reconcile to opening fill');
 return rows;
}
