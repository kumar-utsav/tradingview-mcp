// Candle timestamps are seconds; opening-fill timestamps are bucketed by callers.
export function retestStop({entryPrice,entryCandleTime,resolution,tickSize,direction,bars}) {
 const step=Number(resolution)*60;
 if(![entryPrice,entryCandleTime,tickSize,step].every(Number.isFinite)||tickSize<=0||step<=0||!['long','short'].includes(direction))throw Error('Verified entry, timeframe and instrument tick size required');
 const time=entryCandleTime-step,candle=bars.find(b=>b.time===time);
 if(!candle||![candle.high,candle.low].every(Number.isFinite)||candle.high<candle.low)throw Error('Immediately preceding retest candle required');
 const stopPrice=Number(((direction==='short'?candle.high+2*tickSize:candle.low-2*tickSize)).toFixed(8));
 const distance=Number(((stopPrice-entryPrice)*(direction==='short'?1:-1)).toFixed(8));
 if(distance<=0)throw Error('Retest stop must be on the risk side of entry');
 return {policy:'prior_candle_two_ticks_v1',direction,entry_price:entryPrice,entry_candle_time:entryCandleTime,resolution:String(resolution),tick_size:tickSize,buffer_ticks:2,retest_candle:{time,high:candle.high,low:candle.low},stop_price:stopPrice,stop_distance:distance};
}
