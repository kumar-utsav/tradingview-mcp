"""Check native TradingView reports and rebuild the two NY session trade logs."""
import csv, json
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

root=Path(__file__).resolve().parent
ny=ZoneInfo('America/New_York')
def dt(ms): return datetime.fromtimestamp(int(ms)/1000,ny)
def fmt(ts): return ts.isoformat(timespec='minutes')
def minutes(ts): return ts.hour*60+ts.minute
def dollars(cents): return f'{cents/100:.2f}'
def cents(x): return round(100*x)
def write(name,items):
    with (root/name).open('w',newline='') as out:
        w=csv.DictWriter(out,fieldnames=list(items[0]))
        w.writeheader()
        w.writerows(items)

holidays={'2025-12-25','2026-01-01','2026-01-19','2026-02-16','2026-04-03','2026-05-25','2026-06-19','2026-07-03','2026-09-07','2026-11-26'}
short_days={'2025-12-24','2026-11-27'}
runs=json.loads((root/'runs.json').read_text())
logs={};stats=[];months=defaultdict(Counter)
for name,r in sorted(runs.items()):
    p=r['params'];rr=p['in_0'];slip=p['in_14']
    morning=not name.endswith('control')
    use_bias=morning and not name.endswith('morning')
    assert r['settings'][:4]==['CME_MINI:MES1!','2',1,'1700-1600'] and r['tf']==2
    assert r['settings'][4].startswith('As traded') and r['dates']['backtest']['from']<=1766124000000
    assert r['dates']['backtest']['to']==1797631080000
    assert [p['in_'+str(i)] for i in range(15)]==[int(name[1]),5,1,1,False,use_bias,morning,100000,1,'fixed',1,True,'cash_per_contract',.73,1]
    last=0;cum=0;counts=Counter();logs[name]=[]
    for i,x in enumerate(r['trades'],1):
        e,y=x['entry'],x['exit']
        bos,zone,lo,hi,st,tp,signal,htf,htf_px,htf_ema,fill=e['id'].split('|')
        lo,hi,st,tp,signal=map(float,(lo,hi,st,tp,signal))
        side={'le':1,'se':-1}[e['type']]
        en,ex,br,formed=dt(e['time']),dt(y['time']),dt(bos),dt(zone)
        confirmed,entry_fill=dt(htf),dt(fill)
        assert entry_fill==en+timedelta(minutes=2)
        assert confirmed<=en<confirmed+timedelta(minutes=15) and confirmed.minute%15==0
        if morning: assert 570<=minutes(entry_fill)<=690
        if use_bias: assert (float(htf_px)-float(htf_ema))*side>0
        day=en.date().isoformat();month=day[:7]
        assert '2025-12-19'<=day<='2026-12-18' and en.weekday()<5 and day not in holidays
        assert en.date()==ex.date()==br.date() and formed<en and br<en<ex
        end=780 if day in short_days else 960
        assert 570<=minutes(br)<minutes(en)<minutes(ex)<=end-2
        assert last<=e['time'] and not x.get('isOpen') and x['quantity']==1 and x['tradeNumber']==i
        last=y['time']
        assert e['price']==signal+side*.25*slip
        assert lo<hi and st==(lo-.25 if side>0 else hi+.25)
        assert (signal>hi if side>0 else signal<lo)
        risk=side*(e['price']-st)
        assert risk>0 and tp==e['price']+side*risk*rr
        reason=y['id']
        assert reason in ['Stop','Target','NY close']
        if reason=='Stop': assert y['price']==st-side*.25*slip
        if reason=='Target': assert y['price']==tp
        if reason=='NY close': assert minutes(ex)==end-2
        cost=cents(x['commission'])
        assert cost==146
        net=cents((y['price']-e['price'])*5*side)-cost
        cum+=net
        assert net==cents(x['profit']['value']) and cum==cents(x['cumulativeProfit']['value'])
        stats_here=dict(trades=1,wins=int(net>0),losses=int(net<0),net=net,fee=cost,slippage=125*slip*(1+(reason!='Target')))
        counts.update(stats_here);counts[reason]+=1
        if name in ('R2','R3'): months[month,rr].update(stats_here)
        logs[name].append(dict(target_R=rr,trade=i,side='long' if side>0 else 'short',bos_bar_ET=fmt(br),zone_bar_ET=fmt(formed),entry_bar_ET=fmt(en),entry_fill_ET=fmt(entry_fill),confirmed_15m_end_ET=fmt(confirmed),close_15m=htf_px,ema50_15m=htf_ema,signal_close=signal,entry=e['price'],BPR_low=lo,BPR_high=hi,stop=st,risk_points=risk,target=tp,exit_bar_ET=fmt(ex),exit_fill=y['price'],exit_reason=reason,slippage_usd=dollars(stats_here['slippage']),fees_usd=dollars(cost),net_usd=dollars(net),cumulative_usd=dollars(cum)))
    s=r['all']
    assert (counts['trades'],counts['wins'],counts['losses'],counts['fee'],cum)==(s['totalTrades'],s['numberOfWiningTrades'],s['numberOfLosingTrades'],cents(s['commissionPaid']),cents(s['netProfit']))
    assert not s['totalOpenTrades'] and not r['open']
    stats.append(dict(run=name,trades=s['totalTrades'],wins=counts['wins'],losses=counts['losses'],win_pct=round(s['percentProfitable']*100,2),stops=counts['Stop'],targets=counts['Target'],session_exits=counts['NY close'],fees_usd=dollars(counts['fee']),fill_slippage_usd=dollars(counts['slippage']),net_usd=dollars(cum),max_drawdown_usd=dollars(cents(r['maxDD'])),profit_factor=round(s['profitFactor'],4)))
for name in logs:
    if name.endswith(('warm','repeat','pinned','reloaded')):assert logs[name]==logs[name[:2]]
# Compare entry times, direction, bias data, identical stops and fills for both targets.
fields=('side','bos_bar_ET','zone_bar_ET','entry_bar_ET','entry_fill_ET','confirmed_15m_end_ET','close_15m','ema50_15m','entry','stop')
assert len(logs['R2'])==len(logs['R3'])==45
assert all(a[k]==b[k] for a,b in zip(logs['R2'],logs['R3']) for k in fields)
monthly=[]
for month in ['2025-12']+[f'2026-{n:02d}' for n in range(1,13)]:
    row={'month_ET':month}
    for rr in (2,3):
        m=months[month,rr]
        for k in ('trades','wins','losses','fee','slippage','net'):
            row[f'{rr}R_{k}']=m[k] if k in ('trades','wins','losses') else dollars(m[k])
    row['3R_minus_2R']=dollars(months[month,3]['net']-months[month,2]['net'])
    monthly.append(row)
assert len(monthly)==13
for rr in (2,3):
    stats_r=next(a for a in stats if a['run']==f'R{rr}')
    for k,total in [('net','net_usd'),('fee','fees_usd'),('slippage','fill_slippage_usd'),('wins','wins'),('trades','trades')]:
        assert sum(cents(float(m[f'{rr}R_{k}'])) for m in monthly)==cents(float(stats_r[total]))
    # When both filters are off, the prior full NY window should reproduce exactly.
    stats_r=next(a for a in stats if a['run']==f'R{rr}control')
    assert (stats_r['trades'],stats_r['net_usd'])=={2:(271,'-1776.91'),3:(264,'-1882.94')}[rr]
write('trades.csv',logs['R2']+logs['R3']);write('monthly.csv',monthly);write('checks.csv',stats)
print('Verified',len(runs),'runs,',len(logs['R2'])+len(logs['R3']),'primary trades')
