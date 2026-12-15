import {restoreMarks,selectMarks} from '../src/core/replay-markings.js';
import {loadDayMarkings} from '../src/core/day-markings.js';
import {removeJournalAnnotations,showDrawingsForCapture} from './journal-screenshot.mjs';
import {finishDrawingSnapshot} from './drawings-only.mjs';
import {replayFinalRR} from '../src/core/final-rr.js';
import {planAnnotation,renderTrade} from './journal-annotate.mjs';
import {annotateFuturesFills,cleanupFuturesFills} from './futures-fill-annotations.mjs';
import {capturedTicks} from '../src/core/captured-ticks.js';
import {readPositionRR,positionRR} from '../src/core/position-rr.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {evaluate,evaluateAsync,getClient,disconnect} from '../src/connection.js';
import {captureChartScreenshot,captureIsolatedTradeScreenshots,frozenChartEvidenceExpression} from '../src/core/trading-sync.js';
import {replaySnapshotExpression,buildReplayLedger,ledgerByEntry,mapReplayDrawings,REPLAY_FEE_MODEL} from '../src/core/replay-capture.js';
import {getPineLabels,getPineLines,getPineBoxes} from '../src/core/data.js';
import {preflight,capturePrompts,captureAnswers} from './capture-review.mjs';
import {preflightNotes} from './capture-notes.mjs';
import {isoDate} from './verify-tags.mjs';
import {assertCapturePath} from './capture-paths.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
async function write(file,value){const h=await fs.open(file,'wx');try{await h.writeFile(value);await h.sync();}finally{await h.close();}}
const json=x=>JSON.stringify(x,null,2);
const dollars=x=>(x<0?'−$':'$')+Math.abs(x).toFixed(2);
export function replayReport(ledger){
  const lines=[`# ${ledger.date} ${ledger.symbol} replay capture`,'',
    `${ledger.trade_count} ${ledger.grouping==='per_entry'?'entry records · '+ledger.position_count+' positions':'flat-to-flat trades'} · ${ledger.fill_count} fills · ${ledger.matched_row_count} matched rows · ${dollars(ledger.net_pnl)} net replay P/L`,
    '',`Point value: ${ledger.instrument.point_value} ${ledger.instrument.currency}/point/contract. Tick size: ${ledger.instrument.tick_size}. Times: Pacific.`,
    '', 'Costs are the replay report’s recorded costs. Drawing geometry is current planning evidence; it does not prove initial stops, stop changes or realized R.',
    '', 'Status: local capture; not saved in the trading app. The legacy backtest endpoint cannot preserve this ledger.',''];
  ledger.trades.forEach((t,i)=>{
    lines.push(`## ${i+1}. ${t.direction} ${t.entry_candle}–${t.exit_candle||'open'} · ${dollars(t.net_pnl)}`,'',
      `Entered ${t.entered_quantity} contracts in total; peak open size ${t.peak_quantity}. Gross ${dollars(t.gross_pnl)}; recorded commission ${dollars(t.commission)}.`,
      '', '| Pacific time | Action | Side | Contracts | Price | Position after |', '|---|---|---|---:|---:|---:|');
    for(const f of t.transactions)lines.push(`| ${f.date} ${f.time} | ${f.action} | ${f.side} | ${f.quantity} | ${f.price.toFixed(2)} | ${f.position_after} |`);
    lines.push('', '| Entry time | Entry | Exit time | Exit | Contracts | Net P/L |','|---|---:|---|---:|---:|---:|');
    for(const m of t.matched_lots)lines.push(`| ${new Date(m.entry_time).toLocaleTimeString('en-GB',{timeZone:'America/Los_Angeles'})} | ${m.entry_price.toFixed(2)} | ${new Date(m.exit_time).toLocaleTimeString('en-GB',{timeZone:'America/Los_Angeles'})} | ${m.exit_price.toFixed(2)} | ${m.quantity} | ${dollars(m.net_pnl)} |`);
    lines.push('',`Screenshot: [position-${i+1}.png](position-${i+1}.png)`,'');
  });
  return lines.join('\n');
}

export function replayAnnotationTrade(trade,instrument,resolution,index) {
  return {id:index+1,ticker:trade.ticker,type:'Futures',outcome:trade.outcome,
    time_frame:Number(resolution),instrument,transactions:trade.transactions.map(f=>({
      side:f.side,quantity:f.quantity,price:f.price,filledTime:new Date(f.timestamp).toISOString(),instrumentType:'FUTURES'
    }))};
}

export async function captureReplayAnnotations(ledger,evidence,directory,{render=renderTrade}={}) {
  const bars=evidence.bars.map(b=>({time:b[0],open:b[1],high:b[2],low:b[3],close:b[4]}));
  const seen=new Set(),images=[];
  for(const [index,trade] of ledger.trades.entries()) {
    const source=replayAnnotationTrade(trade,ledger.instrument,evidence.identity.resolution,index);
    const plan=planAnnotation(source,bars,evidence.identity.resolution);
    const receipt=await render(plan,directory,seen);
    trade.chart_annotations={...receipt,chart_path:path.join(directory,`position-${index+1}.png`)};
    trade.drawing={id:receipt.position_entity_id,match_basis:'generated_from_replay_fills',
      entry_time:plan.start.time,entry_price:plan.start.price,current_stop_distance:plan.stop_distance,
      current_target_distance:Math.abs(plan.end.price-plan.start.price),historical_initial_risk_verified:false};
    trade.stop_evidence=receipt.stop_evidence;
    trade.position_rr=receipt.position_rr;
    trade.rr=positionRR({position_entity_id:trade.drawing.id,position_rr:trade.position_rr});
    trade.rr_evidence=`TradingView generated position tool label: ${trade.position_rr.label}`;
    images.push({source_id:trade.source_id,screenshot:{base64:(await fs.readFile(receipt.chart_path)).toString('base64')}});
    await fs.unlink(receipt.chart_path);
  }
  return images;
}

export async function freezeReplayDay(date,directory,{deps={},grouping='per_entry',notesOnly=false,automaticPositions=true}={}){
  date=isoDate(date);
  directory=assertCapturePath(directory);
  const readiness=await (deps.preflight||(notesOnly?preflightNotes:preflight))('backtest');
  if(readiness?.ready!==true)throw Error('Backtest capture backend is not ready');
  const readAsync=deps.evaluateAsync||deps.evaluate||evaluateAsync;
  directory=path.resolve(directory);await fs.mkdir(path.dirname(directory),{recursive:true});await fs.mkdir(directory);
  const snapshot=await readAsync(replaySnapshotExpression);
  await write(path.join(directory,'replay-raw.json'),json(snapshot));
  const original=await (deps.captureFull|| (async()=>{const c=await getClient();return (await c.Page.captureScreenshot({format:'png'})).data;}))();
  if(!original)throw Error('Original replay screenshot was empty');
  await write(path.join(directory,'annotated-start.png'),Buffer.from(original,'base64'));
  const restoreDrawingVisibility=await showDrawingsForCapture(readAsync);
  try {
    return await captureVisibleReplayDay(date,directory,{deps,grouping,notesOnly,automaticPositions,readiness,snapshot,restoreDrawingVisibility});
  } finally {
    await restoreDrawingVisibility();
  }
}

async function captureVisibleReplayDay(date,directory,{deps,grouping,notesOnly,automaticPositions,readiness,snapshot,restoreDrawingVisibility}){
  const read=deps.evaluate||evaluate,readAsync=deps.evaluateAsync||deps.evaluate||evaluateAsync;
  const capture=deps.captureScreenshot||(async()=>{const c=await getClient();return (await c.Page.captureScreenshot({format:'png'})).data;});
  const evidence=await read(frozenChartEvidenceExpression(date,false,false));
  const capturedAt=new Date().toISOString();
  await write(path.join(directory,'recovery.json'),json({snapshot,evidence}));
  if(snapshot.symbol!==evidence.identity.symbol)throw Error('Replay report and chart symbols do not match');
  const liveMarks=selectMarks(evidence.drawings);
  const archived=await (deps.loadDayMarkings||loadDayMarkings)(date,snapshot.symbol);
  const archivedOnly=(archived?.marks||[]).filter(mark=>!liveMarks.some(live=>
    live.name===mark.name && live.points.every((point,i)=>
      Math.abs(point.price-mark.points[i].price)<1e-7 &&
      (mark.name==='horizontal_line'||point.time===mark.points[i].time))));
  const replayMarkings={symbol:snapshot.symbol,marks:[...liveMarks,...archivedOnly]};
  const rawLedger=snapshot.report.filledOrders.length?buildReplayLedger(snapshot,date):null;
  if(!rawLedger?.trades.length){
    if(!snapshot.report.filledOrders.length &&
      (snapshot.report.firstTradeIndex!==0||!Array.isArray(snapshot.report.trades)||snapshot.report.trades.length))
      throw Error('Complete empty replay report required for a drawings-only capture');
    if(!evidence.identity.last_bar)throw Error('The requested session has no loaded candle to verify a drawings-only capture');
    const current=await read(frozenChartEvidenceExpression(date,true,false));
    if(json(current)!==json(evidence.identity)||json(await readAsync(replaySnapshotExpression))!==json(snapshot))
      throw Error('Chart or replay report changed during drawings-only capture');
    await restoreDrawingVisibility();
    return finishDrawingSnapshot(directory,{source:'backtest',date,snapshot:replayMarkings,capturedAt},deps.saveDayMarkings);
  }
  const ledger=grouping==='per_entry'?ledgerByEntry(rawLedger):rawLedger;
  if(ledger.trades.some(t=>t.status!=='closed'))throw Error('Open replay position retained in recovery; completed-trade capture requires a flat position');
  if(!automaticPositions)ledger.trades=mapReplayDrawings(ledger,evidence);
  const candleSeconds=Number(evidence.identity.resolution)*60;
  if(!Number.isSafeInteger(candleSeconds)||candleSeconds<=0)throw Error('Minute chart resolution required for replay capture');
  for(const t of ledger.trades){
    t.tick_capture=capturedTicks(t.matched_lots,ledger.instrument.tick_size);
    if(!automaticPositions){
    t.position_rr=await (deps.readPositionRR||readPositionRR)(t.drawing.id,{evaluateChart:read});
    t.rr=positionRR({position_entity_id:t.drawing.id,position_rr:t.position_rr});
    t.rr_evidence=`TradingView position tool ${t.drawing.id} label: ${t.position_rr.label}`;
    }
    const from=evidence.identity.visible_range.from*1000,to=evidence.identity.visible_range.to*1000;
    if(t.entry_time<from||t.exit_time>to)throw Error('Full trade is outside the visible chart; recovery retained, no successful capture sealed');
    const entryCandle=Math.floor(t.entry_time/1000/candleSeconds)*candleSeconds;
    if(!evidence.bars.some(b=>b[0]===entryCandle))throw Error('Entry candle not loaded');
  }
  const generated=[];
  let markingIds=[];
  const identity=json(evidence.identity),reportIdentity=json(snapshot);
  async function unchanged(){
    const current=await read(frozenChartEvidenceExpression(date,true,false));
    current.drawings=current.drawings?.filter(d=>!generated.includes(d.id)&&!markingIds.includes(d.id));
    if(json(current)!==identity||json(await readAsync(replaySnapshotExpression))!==reportIdentity)throw Error('Chart or replay fills changed during capture; retain recovery and coordinate a retry');
  }
  await unchanged();
  const graphics={};
  for(const [kind,reader] of Object.entries(deps.graphics||{labels:getPineLabels,lines:getPineLines,boxes:getPineBoxes})){
    graphics[kind]=[];
    for(const study of evidence.studies){
      try{graphics[kind].push(await reader({study_filter:study.name,max_labels:50}));}
      catch(e){graphics[kind].push({study:study.name,success:false,error:e.message});}
    }
  }
  let images;
  await unchanged();
  try {
    if(archivedOnly.length){
      const present=selectMarks(evidence.drawings.map(d=>({...d,replayOwned:false})));
      markingIds=await readAsync(`(()=>{const chart=window.TradingViewApi._activeChartWidgetWV.value();
        if(chart.symbol()!==${json(snapshot.symbol)})throw Error('Chart changed before restoring day drawings');
        return (${restoreMarks})(chart,${json(archivedOnly)},${json(present)},${evidence.identity.last_bar?.[0]||0})
          .then(ids=>ids.map(String));})()`);
    }
    const day=await capture(read);if(!day)throw Error('Day screenshot was empty');
    await write(path.join(directory,'day.png'),Buffer.from(day,'base64'));
    images=automaticPositions
    ? await (deps.captureAnnotations||captureReplayAnnotations)(ledger,evidence,directory)
    : await (deps.isolate||captureIsolatedTradeScreenshots)(ledger.trades,ledger.trades.map(t=>({source_id:t.source_id,drawing_id:t.drawing.id})),{
    evaluate:read,evaluateAsync:readAsync,
    beforeTrade:async target=>{const index=ledger.trades.findIndex(t=>t.source_id===target.source_id),trade=ledger.trades[index];trade.fill_annotations=[];try{await (deps.annotateFills||annotateFuturesFills)(trade,snapshot.resolution,generated,trade.fill_annotations);}finally{await write(path.join(directory,`fill-annotations-${index+1}.json`),json({source_id:trade.source_id,generated_ids:[...generated],annotations:trade.fill_annotations}));}},
    afterTrade:async()=>{await (deps.cleanupFills||cleanupFuturesFills)(generated);},
    captureScreenshot:async()=>{await unchanged();const image=await capture(read);await unchanged();return image;}
    },day);
  } finally {
    if(markingIds.length)await removeJournalAnnotations(markingIds,{evaluate:read,remove:deps.removeDrawing});
    markingIds=[];
  }
  await unchanged(); // Includes restored geometry/range, replay clock and full report.
  if(images.length!==ledger.trades.length||images.some((im,i)=>im.source_id!==ledger.trades[i].source_id||!im.screenshot?.base64))throw Error('Incomplete or mismatched isolated replay screenshots');
  for(let i=0;i<images.length;i++)await write(path.join(directory,`position-${i+1}.png`),Buffer.from(images[i].screenshot.base64,'base64'));
  for(const trade of ledger.trades)trade.rr_metrics=replayFinalRR(trade,ledger.trades);
  const frozen={version:1,capture_kind:'replay_fills',...(notesOnly?{notes_only:true}:{questionnaire_version:1}),idempotency_key:randomUUID(),frozen_at:new Date().toISOString(),
    ledger,replay_markings:{...replayMarkings,captured_at:capturedAt},evidence:{...evidence,graphics},screenshot_mapping:images.map((im,i)=>({source_id:im.source_id,file:`position-${i+1}.png`}))};
  if(notesOnly && readiness.capabilities?.modeled_replay_fees===true && /^(MES|MNQ)(1!|[FGHJKMNQUVXZ]\d{1,4})?$/.test(ledger.symbol.split(':').pop()))
    frozen.fee_model={id:REPLAY_FEE_MODEL,request_id:frozen.idempotency_key,applied_at:frozen.frozen_at};
  await write(path.join(directory,'frozen.json'),json(frozen));
  await write(path.join(directory,'ledger.json'),json(ledger));
  await write(path.join(directory,'report.md'),replayReport(ledger));
  if(!notesOnly)await write(path.join(directory,'review-input.json'),json({version:1,capture_kind:'replay_fills',date,page_type:'backtest',pack_id:path.basename(directory),user_finished:false,note_summary_required:true,
    prompts:capturePrompts('backtest'),raw_dictation:'',trades:ledger.trades.map((t,i)=>({number:i+1,source_id:t.source_id,
      document:{version:1,pack_id:path.basename(directory),source_id:t.source_id,note_summary:'',answers:captureAnswers('backtest'),references:{direction:t.direction},
        observations:{obstacles:[],stop_changes:[],management_events:[]},exceptions:[]}}))}));
  const files=['replay-raw.json','annotated-start.png','recovery.json','day.png','frozen.json','ledger.json','report.md',...images.map((_,i)=>`position-${i+1}.png`)];
  const hashes=Object.fromEntries(await Promise.all(files.map(async name=>[name,sha(await fs.readFile(path.join(directory,name)))])));
  const ready={date,capture_kind:'replay_fills',...(notesOnly?{notes_only:true}:{questionnaire_version:1}),chart_released:true,visual_review_required:true,
    trade_count:ledger.trade_count,fill_count:ledger.fill_count,matched_row_count:ledger.matched_row_count,net_pnl:ledger.net_pnl,
    ingestion_complete:false,publication_status:'awaiting_review_and_backend_readiness',sealed_file_hashes:hashes,directory};
  await restoreDrawingVisibility();
  await write(path.join(directory,'chart-ready.json'),json(ready));return ready;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{const [date,directory,grouping]=process.argv.slice(2);if(!date||!directory)throw Error('Usage: replay-backtest-freeze.mjs DATE NEW_PACK');console.log(json(await freezeReplayDay(date,directory,{grouping:grouping||'per_entry',notesOnly:true})));}
  finally{await disconnect();}
}
