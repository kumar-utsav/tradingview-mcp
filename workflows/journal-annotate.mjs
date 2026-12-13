import {snapshotExpression,validateMarkSnapshot} from '../src/core/replay-markings.js';
import {frozenChartEvidenceExpression} from '../src/core/trading-sync.js';
import {finishDrawingSnapshot} from './drawings-only.mjs';
import {retestStop} from '../src/core/retest-stop.js';
import {isFuturesJournal, journalChartSymbol, journalTargetExit} from './journal-instrument.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {assertCapturePath} from './capture-paths.mjs';
import { pathToFileURL } from 'node:url';
import { disconnect, evaluate } from '../src/connection.js';
import { getState, getVisibleRange, setSymbol } from '../src/core/chart.js';
import { status as replayStatus } from '../src/core/replay.js';
import { getOhlcv } from '../src/core/data.js';
import { drawShape, getProperties, setVisualOrder } from '../src/core/drawing.js';
import { captureJournalTradeImage, removeJournalAnnotations, showDrawingsForCapture } from './journal-screenshot.mjs';
import { reviewTemplate, entryCandleTime, positionRR, parsePositionRRLabel, isoDate } from './journal-capture.mjs';

const CHART = 'window.TradingViewApi._activeChartWidgetWV.value()';
const STOP = 0.5;
const FILL_FONT_SIZE = 12;
const round = n => Math.round(n * 1e8) / 1e8;
const bucket = (milliseconds, seconds) => Math.floor(milliseconds / 1000 / seconds) * seconds;
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export function planAnnotation(trade, bars, resolution) {
  const seconds = Number(resolution) * 60;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw Error(`Trade ${trade.id}: minute chart resolution required`);
  const kind = String(trade.type).toLowerCase();
  const futures=isFuturesJournal(trade),tickSize=trade.instrument?.tick_size;
  if(futures&&(!Number.isFinite(tickSize)||tickSize<=0))throw Error('Verified futures tick size required');
  if (!futures&&!['call', 'put'].includes(kind)) throw Error(`Trade ${trade.id}: Call or Put required`);
  const fills = (trade.transactions || []).map((fill, index) => ({
    index, side: String(fill.side || '').toUpperCase(), quantity: Number(fill.quantity),
    price: Number(fill.price), filled_time: fill.filledTime,
    millis: Date.parse(String(fill.filledTime || '')),
  })).sort((a, b) => a.millis - b.millis || a.index - b.index);
  if (!fills.length || fills.some(f => !Number.isFinite(f.millis) || !['BUY', 'SELL'].includes(f.side) || !Number.isFinite(f.quantity) || f.quantity <= 0 || !Number.isFinite(f.price) || f.price < 0)) throw Error(`Trade ${trade.id}: invalid fill data`);
  let open = 0; let final = null;
  for (const fill of fills) {
    open += fill.side === fills[0].side ? fill.quantity : -fill.quantity;
    if (open < 0) throw Error(`Trade ${trade.id}: fills reverse the open position`);
    if (open === 0) final = fill;
  }
  if (open !== 0 || !final) throw Error(`Trade ${trade.id}: final flat exit is missing`);
  const firstTime = bucket(fills[0].millis, seconds);
  const lastTime = bucket(final.millis, seconds);
  const entryTime = futures?firstTime:entryCandleTime(trade);
  if (entryTime > firstTime || entryTime % seconds !== 0) throw Error(`Trade ${trade.id}: stored entry_candle is after the first fill or is not aligned to the chart timeframe`);
  const byTime = new Map(bars.map(bar => [Number(bar.time), bar]));
  const entry = byTime.get(entryTime);
  if (!entry || !byTime.has(lastTime)) throw Error(`Trade ${trade.id}: entry or final exit candle is not loaded`);
  const window = bars.filter(bar => bar.time >= firstTime && bar.time <= lastTime).sort((a, b) => a.time - b.time);
  if (window.length !== (lastTime - firstTime) / seconds + 1) throw Error(`Trade ${trade.id}: candle history has a gap during the trade`);
  const short = futures?fills[0].side==='SELL':kind === 'put';
  let mfe = window[0];
  for (const bar of window.slice(1)) if (short ? bar.low < mfe.low : bar.high > mfe.high) mfe = bar;
  const entryPrice = futures?fills[0].price:Number(short ? entry.low : entry.high);
  let target = Number(short ? mfe.low : mfe.high);
  let stopDistance=futures?20*tickSize:STOP;
  let stop = round(entryPrice + (short ? stopDistance : -stopDistance));
  let exitBand=null;
  if(futures&&trade.stop_policy==='legacy'){
    // Entry views carry their own allocated fills, not the parent outcome.
    const cash=fills.reduce((sum,f)=>sum+(f.side==='SELL'?1:-1)*f.quantity*f.price,0);
    const outcome=trade.journal_trade_id?Math.sign(cash):String(trade.outcome).toLowerCase()==='win'?1:String(trade.outcome).toLowerCase()==='loss'?-1:Math.sign(cash);
    exitBand=outcome<0?'stop':'target';
    const bandExit=exitBand==='target'?journalTargetExit(trade):final;
    const move=(bandExit.price-entryPrice)*(short?-1:1);
    if((exitBand==='target'&&move<0)||(exitBand==='stop'&&move>0))throw Error(`Trade ${trade.id}: selected exit is on the wrong side for its outcome`);
    if(exitBand==='target')target=bandExit.price;
    else {stop=final.price;stopDistance=Math.abs(stop-entryPrice);}
  }
  let stopEvidence;
  if(trade.stop_policy!=='legacy'){
    stopEvidence=retestStop({entryPrice,entryCandleTime:entryTime,resolution,tickSize,direction:short?'short':'long',bars});
    stop=stopEvidence.stop_price;stopDistance=stopEvidence.stop_distance;
    if(futures){exitBand='target';const best=journalTargetExit({...trade,outcome:'Win',journal_trade_id:undefined});if((best.price-entryPrice)*(short?-1:1)>=0)target=best.price;else exitBand=null;}
  }
  if (![entryPrice, target, stop].every(Number.isFinite)) throw Error(`Trade ${trade.id}: invalid candle prices`);
  return {
    id: trade.id, futures, position_policy:futures?'farthest_exit_v2':undefined, exit_band:exitBand, final_exit_price:final.price, symbol: trade.ticker, resolution: String(resolution),
    position_tool: short ? 'short_position' : 'long_position',
    first_entry_time: fills[0].filled_time, final_exit_time: final.filled_time,
    start: { time: entryTime, price: entryPrice },
    end: { time: lastTime, price: target },
    mfe: { time: mfe.time, price: Number(short ? mfe.low : mfe.high) },
    stop_price: stop, stop_distance: stopDistance,stop_evidence:stopEvidence,
    fills: fills.map(fill => {
      const time = bucket(fill.millis, seconds);
      if (!byTime.has(time)) throw Error(`Trade ${trade.id}: fill candle ${fill.filled_time} is not loaded`);
      return { transaction_index: fill.index, side: fill.side, quantity: fill.quantity,
        price: fill.price, filled_time: fill.filled_time, time,
        text: `${fill.side} ${fill.quantity} @ $${fill.price.toFixed(2)}` };
    }),
  };
}

export {readPositionRR} from '../src/core/position-rr.js';
import {readPositionRR} from '../src/core/position-rr.js';

export async function preservePositionAnchors(entityId, plan, {evaluateChart=evaluate}={}) {
  // Creation quantizes adjusted historical prices to the display tick. The
  // public point setter retains their precision, keeping the actual candle
  // anchor and both price bands consistent with the reviewed OHLC values.
  const points=[plan.start,{time:plan.end.time,price:plan.start.price}];
  await evaluateChart(`window.TradingViewApi._activeChartWidgetWV.value().getShapeById(${JSON.stringify(entityId)}).setPoints(${JSON.stringify(points)})`);
}

export async function chartGeometry() {
  return evaluate(`(function() {
    var chart=${CHART}, model=chart._chartWidget.model(), series=model.mainSeries();
    var bars=series.bars(), ts=model.timeScale(), ps=series.priceScale(), first=series.firstValue();
    var width=ts.width(), height=ps.height(), out=[];
    for(var i=bars.firstIndex();i<=bars.lastIndex();i++) {
      var bar=bars.valueAt(i); if(!bar) continue;
      var x=ts.timeToCoordinate(bar[0]);
      if(!Number.isFinite(x)||x < -200||x > width+200) continue;
      out.push({time:bar[0],x:x,highY:ps.priceToCoordinate(bar[2],first),lowY:ps.priceToCoordinate(bar[3],first),
        openY:ps.priceToCoordinate(bar[1],first),closeY:ps.priceToCoordinate(bar[4],first)});
    }
    return {width:width,height:height,bars:out};
  })()`);
}

async function restoreExactRange(range) {
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to)) return;
  // The public helper clamps the right edge to the last loaded candle. TradingView
  // itself can represent future whitespace, so restore both logical endpoints.
  const result=await evaluate(`(function() {
    var c=${CHART},ts=c._chartWidget.model().timeScale();
    var current=c.getVisibleRange();
    if(current.from===${range.from}&&current.to===${range.to})return {actual:current};
    var left=ts.timePointToIndex(${range.from}),right=ts.timePointToIndex(${range.to});
    if(!Number.isFinite(left)||!Number.isFinite(right)||left>=right) return {error:'range cannot be mapped'};
    ts.zoomToBarsRange(left,right);
    return {actual:c.getVisibleRange()};
  })()`);
  if (result?.error) throw Error(result.error);
}

function intersects(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function segmentIntersectsBox(start, end, box) {
  let from = 0, to = 1;
  for (const [axis, low, high] of [['x', box.left, box.right], ['y', box.top, box.bottom]]) {
    const delta = end[axis] - start[axis];
    if (delta === 0) {
      if (start[axis] < low || start[axis] > high) return false;
      continue;
    }
    const a = (low - start[axis]) / delta, b = (high - start[axis]) / delta;
    from = Math.max(from, Math.min(a, b));
    to = Math.min(to, Math.max(a, b));
    if (from > to) return false;
  }
  return true;
}

// Lay out the labels in screen pixels so a change in price scale does not make
// them enormous or push them over candles. Each label stays close to its fill.
export function leadersIntersect(a,b,c,d) {
  const cross=(p,q,r)=>(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
  const on=(p,q,r)=>Math.abs(cross(p,q,r))<1e-7&&r.x>=Math.min(p.x,q.x)-1e-7&&r.x<=Math.max(p.x,q.x)+1e-7&&r.y>=Math.min(p.y,q.y)-1e-7&&r.y<=Math.max(p.y,q.y)+1e-7;
  const u=cross(a,b,c),v=cross(a,b,d),w=cross(c,d,a),z=cross(c,d,b);
  return (u*v<0&&w*z<0)||on(a,b,c)||on(a,b,d)||on(c,d,a)||on(c,d,b);
}

export function placeLabels(plan, geometry, {maxVisits=50000,searches,fontSize=FILL_FONT_SIZE,minHorizontalDistance=18}={}) {
  const visible = geometry.bars.filter(b => b.x >= 0 && b.x <= geometry.width);
  if (!visible.length) throw Error(`Trade ${plan.id}: no visible candles`);
  const gaps = visible.slice(1).map((bar, i) => Math.abs(bar.x - visible[i].x)).filter(n => n > 0).sort((a, b) => a - b);
  const candleHalfWidth = Math.min(5, (gaps[Math.floor(gaps.length / 2)] || 10) * .3) + 1;
  const anchorRadius = Math.min(6, (gaps[Math.floor(gaps.length / 2)] || 10) * .3);
  // Wicks are thin; treating their entire high/low span as a padded body can
  // block a leader at its starting point beside a neighboring tall wick.
  const candleBoxes = visible.flatMap(bar => [
    {time:bar.time,left:bar.x-1.5,right:bar.x+1.5,top:bar.highY-2,bottom:bar.lowY+2},
    {time:bar.time,left:bar.x-candleHalfWidth,right:bar.x+candleHalfWidth,
      top:Math.min(bar.openY ?? bar.highY,bar.closeY ?? bar.lowY)-1,
      bottom:Math.max(bar.openY ?? bar.highY,bar.closeY ?? bar.lowY)+1},
  ]);
  // Reserve all fill anchors before placing the first note, including later fills.
  const anchorClearance = plan.fills.flatMap(fill => {
    const bar = visible.find(item => item.time === fill.time);
    return bar ? (Number.isFinite(fill.anchor_y)?[fill.anchor_y]:[bar.highY-8,bar.lowY+8]).map(y => ({
      time:fill.time,left:bar.x-14,right:bar.x+14,top:y-14,bottom:y+14,
    })) : [];
  });
  function candidates(fill, distances, reach) {
    const anchor = geometry.bars.find(b => b.time === fill.time);
    if (!anchor || anchor.x < 8 || anchor.x > geometry.width - 8) throw Error(`Trade ${plan.id}: fill ${fill.transaction_index} is outside the visible chart`);
    const width = Math.ceil(fill.text.length * fontSize * 0.6 + 16);
    const height = fontSize + 10;
    const found = [];
    for (const sign of [1, -1]) {
      // Opposite fills in one candle need separate, visible wick anchors.
      const opposite=plan.fills.some(other=>other.time===fill.time&&['BUY','SELL'].includes(other.side)&&other.side!==fill.side);
      if(!Number.isFinite(fill.anchor_y)&&['BUY','SELL'].includes(fill.side)&&opposite&&sign!==(fill.side==='BUY'?1:-1))continue;
      const anchorY = Number.isFinite(fill.anchor_y)?fill.anchor_y:(sign === 1 ? anchor.lowY + 8 : anchor.highY - 8);
      for (const dy of distances) {
        for (const near of visible) {
          const dx = near.x - anchor.x;
          if (Math.abs(dx) < minHorizontalDistance || Math.abs(dx) > reach) continue;
          const y = anchorY + sign * dy;
          const leaderStart = {x:anchor.x,y:anchorY}, leaderEnd = {x:near.x,y};
          // TradingView text starts at its point and extends right/down; it is
          // not centered on that point. Keep a small conservative padding.
          const box = { left: near.x-4, right: near.x+width, top: y-4, bottom: y+height };
          if (box.left < 10 || box.right > geometry.width - 10 || box.top < 14 || box.bottom > geometry.height - 24) continue;
          if (anchorClearance.some(other => intersects(box, other))) continue;
          if (visible.some(bar => bar.x >= box.left - 5 && bar.x <= box.right + 5 && bar.highY <= box.bottom + 5 && bar.lowY >= box.top - 5)) continue;
          if (candleBoxes.some(obstacle => !(Number.isFinite(fill.anchor_y)&&obstacle.time===fill.time) && segmentIntersectsBox(leaderStart, leaderEnd, obstacle))) continue;
          // Neighboring candles can be less than 14px apart at the user's zoom.
          // Keep the full 14px exclusion for note boxes, but protect the actual
          // connector endpoints with a smaller radius so adjacent anchors do not
          // make every possible leader fail merely at its own starting point.
          if (anchorClearance.some(other => other.time !== fill.time && segmentIntersectsBox(leaderStart, leaderEnd, {
            left:(other.left+other.right)/2-anchorRadius,right:(other.left+other.right)/2+anchorRadius,
            top:(other.top+other.bottom)/2-anchorRadius,bottom:(other.top+other.bottom)/2+anchorRadius,
          }))) continue;
          const score = Math.hypot(dx, dy) + (sign === 1 ? 0 : 35);
          found.push({ ...fill, anchor:{time:fill.time,x:anchor.x,y:anchorY},
            label:{time:near.time,x:near.x,y},bounds:box,score });
        }
      }
    }
    return found.sort((a,b)=>a.score-b.score);
  }
  // Choose the entire cluster together: a greedy early note can occupy the only
  // safe lane for a later fill, even though another complete layout exists.
  for(const search of searches || [{distances:[25,45,65,85,105,125,145,165],reach:180},
    {distances:[45,70,95,120,145,170,195,220],reach:250},
    {distances:[95,145,195,245,295,345,395,445,495],reach:400}]) {
    const options=plan.fills.map(fill=>candidates(fill,search.distances,search.reach));
    if(options.some(list=>!list.length))continue;
    const order=options.map((list,index)=>({index,count:list.length})).sort((a,b)=>a.count-b.count);
    const selected=new Array(plan.fills.length),chosen=[];
    let visits=0;
    function choose(depth) {
      if(depth===order.length)return true;
      if(++visits>maxVisits)return false;
      const fits=note=>!chosen.some(other=>((note.anchor.x===other.anchor.x&&note.anchor.y===other.anchor.y)
        ? Math.abs((note.label.x-note.anchor.x)*(other.label.y-other.anchor.y)-(note.label.y-note.anchor.y)*(other.label.x-other.anchor.x))<1e-7
        : leadersIntersect(note.anchor,note.label,other.anchor,other.label))||intersects(note.bounds,other.bounds)||
          segmentIntersectsBox(note.anchor,note.label,other.bounds)||
          segmentIntersectsBox(other.anchor,other.label,note.bounds));
      let index=order[depth].index, available;
      if(searches){
        for(let i=0;i<options.length;i++)if(!selected[i]){
          const candidates=options[i].filter(fits);
          if(!candidates.length)return false;
          if(!available||candidates.length<available.length){index=i;available=candidates;}
        }
      }else available=options[index].filter(fits);
      for(const note of available) {
        selected[index]=note;chosen.push(note);
        if(choose(depth+1))return true;
        chosen.pop();selected[index]=undefined;
        if(visits>maxVisits)break;
      }
      return false;
    }
    if(choose(0))return selected;
  }
  throw Error(`Trade ${plan.id}: no jointly clear label layout at the preserved zoom`);
}

export async function pixelPrices(placements) {
  const values = placements.flatMap(p => [p.anchor.y, p.label.y]);
  const prices = await evaluate(`(function() {
    var s=${CHART}._chartWidget.model().mainSeries(), p=s.priceScale(), first=s.firstValue();
    return ${JSON.stringify(values)}.map(function(y){return p.coordinateToPrice(y,first)});
  })()`);
  placements.forEach((p, i) => {
    p.anchor.price = Number.isFinite(p.anchor_y)?p.price:round(prices[2 * i]);
    p.label.price = round(prices[2 * i + 1]);
  });
}

async function assertDrawing(id, name, point) {
  const shape = await getProperties({ entity_id: id });
  if (shape.name !== name || !shape.points?.length || Math.abs(Number(shape.points[0].price) - point.price) > 0.02 || Number(shape.points[0].time) !== point.time) throw Error(`Drawing ${id} did not read back as ${name}`);
  return shape;
}

export function positionToolLevels(plan, tickSize) {
  if (!Number.isFinite(tickSize) || tickSize <= 0) throw Error('Position tool requires the underlying tick size');
  // TradingView's stopLevel/profitLevel are tick counts, not price distances.
  // Historical candles can contain sub-cent trades. Fractional tick counts are
  // supported by the drawing API; preserve the actual price instead of rounding.
  const stopLevel = round(Math.abs(plan.start.price - plan.stop_price) / tickSize);
  const profitLevel = round(Math.abs(plan.end.price - plan.start.price) / tickSize);
  if (Math.abs(stopLevel * tickSize - plan.stop_distance) > 1e-6 ||
      Math.abs(profitLevel * tickSize - Math.abs(plan.end.price - plan.start.price)) > 1e-6) {
    throw Error(`Trade ${plan.id}: position levels cannot be represented at the underlying tick size`);
  }
  return { stopLevel, profitLevel };
}

export function validatePositionPrices(plan, drawing, tickSize) {
  const short = plan.position_tool === 'short_position';
  const entry = Number(drawing.points?.[0]?.price);
  const stopTicks = Number(drawing.properties?.stopLevel);
  const profitTicks = Number(drawing.properties?.profitLevel);
  const stop = entry + (short ? 1 : -1) * stopTicks * tickSize;
  const target = entry + (short ? -1 : 1) * profitTicks * tickSize;
  if (![entry, stopTicks, profitTicks, stop, target].every(Number.isFinite) ||
      Math.abs(entry - plan.start.price) > 1e-6 ||
      Math.abs(stop - plan.stop_price) > 1e-6 || Math.abs(target - plan.end.price) > 1e-6 ||
      Number(drawing.points?.[1]?.time) !== plan.end.time) {
    throw Error(`Trade ${plan.id}: rendered position stop/target prices did not read back`);
  }
  return { stop, target };
}

export async function drawTradeAnnotations(plan, {disableSave=false,geometry:providedGeometry}={}) {
  const created = [];
  const draw = args => drawShape({...args,disableSave});
  let completed = false;
  try {
    const geometry = providedGeometry || await chartGeometry();
    const entryBar = geometry.bars.find(bar => bar.time === plan.start.time);
    if (!entryBar || entryBar.x < 0 || entryBar.x > geometry.width) throw Error(`Trade ${plan.id}: stored entry_candle is outside the preserved view`);
    if(plan.futures){
      const ys=await evaluate(`(()=>{var s=${CHART}._chartWidget.model().mainSeries();return ${JSON.stringify(plan.fills.map(f=>f.price))}.map(p=>s.priceScale().priceToCoordinate(p,s.firstValue()));})()`);
      plan.fills.forEach((f,i)=>{if(!Number.isFinite(ys[i]))throw Error('Exact fill coordinate unavailable');f.anchor_y=ys[i];});
    }
    const placements = placeLabels(plan, geometry);
    await pixelPrices(placements);
    const tickSize = await evaluate(`(function() {
      var info=${CHART}._chartWidget.model().mainSeries().symbolInfo();
      return info && Number(info.minmov) / Number(info.pricescale);
    })()`);
    const levels = positionToolLevels(plan, tickSize);
    const position = await draw({shape:plan.position_tool,point:plan.start,
      point2:{time:plan.end.time,price:plan.start.price},
      overrides:JSON.stringify({...levels,compact:true,fontsize:10})});
    if (!position.entity_id) throw Error(`Trade ${plan.id}: position tool has no ID`);
    created.push(position.entity_id);
    await preservePositionAnchors(position.entity_id,plan);
    const positionRead = await assertDrawing(position.entity_id,plan.position_tool,plan.start);
    validatePositionPrices(plan, positionRead, tickSize);
    const positionRRRead = await readPositionRR(position.entity_id);
    const markers=[];
    for (const p of placements) {
      const color=p.side==='BUY'?'#218838':'#C62828';
      const leader=await draw({shape:'trend_line',point:{time:p.anchor.time,price:p.anchor.price},point2:{time:p.label.time,price:p.label.price},overrides:JSON.stringify({linecolor:color,linewidth:1})});
      if (!leader.entity_id) throw Error(`Trade ${plan.id}: leader line has no ID`);
      created.push(leader.entity_id);
      if(plan.futures)await evaluate(`window.TradingViewApi._activeChartWidgetWV.value().getShapeById(${JSON.stringify(leader.entity_id)}).setPoints(${JSON.stringify([{time:p.anchor.time,price:p.anchor.price},{time:p.label.time,price:p.label.price}])})`);
      await assertDrawing(leader.entity_id,'trend_line',{time:p.anchor.time,price:p.anchor.price});
      const label=await draw({shape:'text',point:{time:p.label.time,price:p.label.price},text:p.text,
        overrides:JSON.stringify({color:'#ffffff',backgroundColor:color,fillBackground:true,backgroundTransparency:0,drawBorder:false,wordWrap:false,fontsize:FILL_FONT_SIZE,bold:false})});
      if (!label.entity_id) throw Error(`Trade ${plan.id}: text label has no ID`);
      created.push(label.entity_id);
      const labelRead=await assertDrawing(label.entity_id,'text',{time:p.label.time,price:p.label.price});
      if (labelRead.properties?.text!==p.text || labelRead.properties?.wordWrap!==false || labelRead.properties?.backgroundColor!==color || Number(labelRead.properties?.fontsize)!==FILL_FONT_SIZE) throw Error(`Trade ${plan.id}: label text or style did not read back`);
      await setVisualOrder({entity_id:label.entity_id,action:'bring_to_front'});
      markers.push({transaction_index:p.transaction_index,entity_id:label.entity_id,leader_entity_id:leader.entity_id,
        side:p.side,quantity:p.quantity,price:p.price,filled_time:p.filled_time,text:p.text,
        anchor_rule:plan.futures?'actual_fill_price':'outside_wick',anchor_time:p.anchor.time,anchor_price:p.anchor.price,candle_time:p.time,label_time:p.label.time,label_price:p.label.price});
    }
    const view=(await getVisibleRange()).visible_range;
    const receipt = {id:plan.id,annotation_ids:created,position_entity_id:position.entity_id,position_start_candle_time:plan.start.time,
      position_end_candle_time:plan.end.time,position_mfe_candle_time:plan.mfe.time,
      position_policy:plan.position_policy,exit_band:plan.exit_band,final_exit_price:plan.final_exit_price,
      position_entry_price:plan.start.price,position_target_price:plan.end.price,
      position_stop_price:plan.stop_price,stop_distance:plan.stop_distance,stop_evidence:plan.stop_evidence,position_rr:positionRRRead,position_tick_size:tickSize,
      position_stop_ticks:levels.stopLevel,position_profit_ticks:levels.profitLevel,
      resolution:plan.resolution,visible_range:view,transaction_markers:markers,
      layout_automated:true,visual_review_required:true};
    completed = true;
    return receipt;
  } finally {
    if (!completed) await removeJournalAnnotations(created);
  }
}

export async function renderTrade(plan, outputDir, seenImages) {
  const {annotation_ids, ...receipt} = await drawTradeAnnotations(plan);
  try {
    const shot=await captureJournalTradeImage({tradeId:plan.id,positionId:receipt.position_entity_id,annotationIds:annotation_ids,seenImages});
    const destination=path.join(outputDir,`trade-${plan.id}.png`);
    await fs.writeFile(destination,shot.image,{flag:'wx'});
    return {...receipt,chart_path:destination,screenshot_checks:shot.screenshot_checks};
  } finally {
    await removeJournalAnnotations(annotation_ids);
  }
}

export function prefillReview(snapshot, outputDir, annotated, skipped, snapshotPath=path.join(outputDir,'before.json')) {
  const draft=reviewTemplate(snapshot,outputDir);
  draft.snapshot_path=path.resolve(snapshotPath);
  const completed=new Map(annotated.map(row=>[row.id,row]));
  draft.trades=draft.trades.filter(row=>completed.has(row.id)).map(row=>{
    const result=completed.get(row.id),a=row.chart_annotations;
    Object.assign(a,{
      replay_markings:result.replay_markings,
      position_entity_id:result.position_entity_id,
      position_policy:result.position_policy,exit_band:result.exit_band,final_exit_price:result.final_exit_price,
      position_target_rule:result.exit_band==='target'?(result.position_policy==='farthest_exit_v2'?'farthest_exit_fill':'final_exit_fill'):a.position_target_rule,
      position_rr:result.position_rr,
      position_tick_size:result.position_tick_size,
      position_start_candle_time:result.position_start_candle_time,
      position_end_candle_time:result.position_end_candle_time,
      position_mfe_candle_time:result.position_mfe_candle_time,
      position_entry_price:result.position_entry_price,
      position_target_price:result.position_target_price,
      position_stop_price:result.position_stop_price,
      stop_distance:result.stop_distance,stop_evidence:result.stop_evidence,
      resolution:result.resolution,
      visible_range:result.visible_range,
      position_created_before_markers:true,
      markers_brought_to_front:true,
      screenshot_checks:result.screenshot_checks,
    });
    for (const marker of a.transaction_markers) {
      const found=result.transaction_markers.find(item=>item.transaction_index===marker.transaction_index);
      if (!found) throw Error(`Trade ${row.id}: missing fill marker ${marker.transaction_index}`);
      marker.entity_id=found.entity_id;
      marker.leader_entity_id=found.leader_entity_id;
      if(isFuturesJournal(snapshot.trades.find(t=>t.id===row.id)))Object.assign(marker,{anchor_rule:found.anchor_rule,anchor_time:found.anchor_time,anchor_price:found.anchor_price});
    }
    row.chart_path=result.chart_path;
    row.rr=positionRR(a);
    row.rr_evidence=`TradingView position tool ${a.position_entity_id} label: ${a.position_rr.label}. Copied directly; no independent RR calculation.`;
    return row;
  });
  draft.skipped=skipped.filter(item=>Number.isSafeInteger(item.id));
  return draft;
}

export async function annotateSnapshot(snapshotPath, { outputDir=path.dirname(path.resolve(snapshotPath)) }={}) {
  outputDir=assertCapturePath(outputDir);
  const snapshot=JSON.parse(await fs.readFile(snapshotPath,'utf8'));
  const trades=snapshot.trades;
  if(!Array.isArray(trades))throw Error('Journal snapshot is missing its trade list');
  if (!trades.length) {
    const date=isoDate(snapshot.date);
    const restoreDrawingVisibility=await showDrawingsForCapture();
    let markings,capturedAt;
    try {
      const identity=frozenChartEvidenceExpression(date,true,false);
      const before=await evaluate(identity);
      if(!before.last_bar)throw Error('Load the requested journal day before capturing its drawings');
      markings=await evaluate(snapshotExpression(CHART));
      capturedAt=new Date().toISOString();
      validateMarkSnapshot(markings,before.symbol);
      if(JSON.stringify(await evaluate(identity))!==JSON.stringify(before))
        throw Error('Chart changed during drawings-only capture');
    } finally {
      await restoreDrawingVisibility();
    }
    await fs.mkdir(outputDir,{recursive:true});
    return finishDrawingSnapshot(outputDir,{source:'journal',date,snapshot:markings,capturedAt});
  }
  const resolutions=[...new Set(trades.map(t=>String(t.time_frame)))];
  if (resolutions.length!==1 || !/^\d+$/.test(resolutions[0])) throw Error('All trades in this batch must use one minute-based chart resolution');
  await fs.mkdir(outputDir,{recursive:true});
  for (const trade of trades) {
    const destination=path.join(outputDir,`trade-${trade.id}.png`);
    if (await fs.stat(destination).then(()=>true,()=>false)) throw Error(`Refusing to overwrite ${destination}`);
  }
  const draftPath=path.join(outputDir,'annotation-draft.json');
  if (await fs.stat(draftPath).then(()=>true,()=>false)) throw Error(`Refusing to overwrite ${draftPath}`);
  const reviewPath=path.join(outputDir,'review.draft.json');
  if (await fs.stat(reviewPath).then(()=>true,()=>false)) throw Error(`Refusing to overwrite ${reviewPath}`);
  const first=Math.min(...trades.flatMap(t=>t.transactions.map(f=>Date.parse(f.filledTime)/1000)));
  const last=Math.max(...trades.flatMap(t=>t.transactions.map(f=>Date.parse(f.filledTime)/1000)));
  if (!Number.isFinite(first)||!Number.isFinite(last)) throw Error('Invalid transaction times');
  const replay=await replayStatus();
  if (replay.is_replay_started && Number(replay.current_date)<last) throw Error(`Replay is at ${new Date(Number(replay.current_date)*1000).toISOString()}, before the last fill. Advance replay past all trades before annotating.`);
  const original=await getState();
  const originalRange=(await getVisibleRange()).visible_range;
  if (String(original.resolution)!==resolutions[0]) throw Error(`Active chart must be at the trades' ${resolutions[0]}-minute timeframe`);
  if (originalRange.from>first || originalRange.to<last) throw Error('The original chart view must include every trade; pan to the session before annotating');
  const range=originalRange;
  const annotated=[];const skipped=[];
  const candleCache=new Map();
  const seenImages=new Set();
  try {
    for (const trade of trades) {
      try {
        const symbol=journalChartSymbol(trade.ticker);
        const state=await getState();
        if (state.symbol!==symbol) await setSymbol({symbol});
        await restoreExactRange(range);
        await sleep(350);
        if(!candleCache.has(symbol)) candleCache.set(symbol,(await getOhlcv({count:2500})).bars);
        const candles=candleCache.get(symbol);
        const instrument=await evaluate(`(()=>{var i=${CHART}._chartWidget.model().mainSeries().symbolInfo();return {type:i.type,tick_size:i.minmov/i.pricescale};})()`);
        if(isFuturesJournal(trade)&&instrument.type!=='futures')throw Error('Futures chart metadata required');
        const plan=planAnnotation({...trade,instrument},candles,resolutions[0]);
        const restoreDrawingVisibility=await showDrawingsForCapture();
        try {
          const replay_markings=await evaluate(snapshotExpression(CHART));
          validateMarkSnapshot(replay_markings,symbol);
          replay_markings.captured_at=new Date().toISOString();
          annotated.push({...await renderTrade(plan,outputDir,seenImages),replay_markings});
        } finally {
          await restoreDrawingVisibility();
        }
      } catch(error) {
        skipped.push({id:trade.id,reason:error.message});
        if (error.captureUnsafe) {
          for (const pending of trades.slice(trades.indexOf(trade)+1)) skipped.push({id:pending.id,reason:'Capture stopped after unverified screenshot or annotation cleanup; coordinate a new capture window'});
          break;
        }
      }
    }
  } finally {
    try {
      const state=await getState();
      if (state.symbol!==original.symbol) await setSymbol({symbol:original.symbol});
      if (originalRange?.from && originalRange?.to) await restoreExactRange(originalRange);
    } catch(error) { skipped.push({id:null,reason:`Could not restore original chart view: ${error.message}`}); }
  }
  const result={date:snapshot.date,source:path.resolve(snapshotPath),requested_range:range,annotated,skipped,
    note:'Screenshots and drawing IDs are drafts. Inspect each image and complete the journal review before saving to the app.'};
  await fs.writeFile(draftPath,JSON.stringify(result,null,2),{flag:'wx'});
  await fs.writeFile(reviewPath,JSON.stringify(prefillReview(snapshot,outputDir,annotated,skipped,snapshotPath),null,2),{flag:'wx'});
  return result;
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [snapshotPath,outputDir]=process.argv.slice(2);
  if (!snapshotPath) throw Error('Usage: node workflows/journal-annotate.mjs /absolute/run/before.json [new-output-directory]');
  try {
    console.log(JSON.stringify(await annotateSnapshot(snapshotPath,{outputDir}),null,2));
  } finally {
    await disconnect();
  }
}
