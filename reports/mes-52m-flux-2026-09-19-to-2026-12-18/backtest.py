"""Run with Python 3.9+ in this directory. All times in output identify 52m bars by open."""
import csv, json, math
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
from collections import Counter
from statistics import mean

root=Path(__file__).resolve().parent
rows=json.loads((root/'series.json').read_text())
t,o,h,l,c,v,bull,bear,bull_rt,bear_rt,flips,_=zip(*rows)
n=len(rows)
start=next(i for i,x in enumerate(t) if x>=1789794000) # 19 Sep 2026 00:00 Chicago
assert n-start==1746 and all(x<y for x,y in zip(t,t[1:]))
assert all(l[i]<=min(o[i],c[i])<=max(o[i],c[i])<=h[i] for i in range(n))
def stamp(i):
    return datetime.fromtimestamp(t[i],ZoneInfo('America/Los_Angeles')).isoformat(timespec='minutes') if i is not None else ''
def tick(x):
    return math.floor(4*x+0.500000001)/4

# Independent calculations based on the public Flux Charts studies, listed in README.md.
def gaps():
    zones=[]
    signals=[{} for x in rows]
    raw=[]
    tr=[]
    checks=[]
    for i in range(n):
        tr.append(max(h[i],c[i-1] if i else h[i])-min(l[i],c[i-1] if i else l[i]))
        if i<9: continue
        atr=mean(tr) if i==9 else (atr*9+tr[-1])/10
        if i<14: continue
        # Short and long volume averages, 50% threshold as displayed.
        good=mean(v[i-4:i+1])>0.5*mean(v[i-14:i+1]) and max(abs(o[i]-c[i-1]),abs(o[i-1]-c[i-2]))<=atr
        side=1 if min(l[i],c[i-1])>h[i-2] else -1 if max(h[i],c[i-1])<l[i-2] else 0
        if good and side:
            low,high=(h[i-2],l[i]) if side>0 else (h[i],l[i-2])
            width=high-low
            if width*6>atr:
                raw.append((i,low,high))
                zones.append(('FVG',i,side,low,high,None,i))
            bodies=[c[j]-o[j] for j in range(i-2,i+1)]
            same=min(bodies)>=0 or max(bodies)<0
            if i>=n-1750 and same and width*1.25>atr and abs(bodies[1])*1.25>=1.5*(abs(bodies[0])+abs(bodies[2])):
                zones.append(('base',i,side,low,high,None,i))
        live=[]
        flipped=False
        for kind,origin,d,a,b,flip,touch in zones:
            if kind=='base':
                if (c[i]<a if d>0 else c[i]>b):
                    flipped=True
                    if i-origin>=3:
                        live.append(('IFVG',origin,-d,a,b,i,i))
                    continue
                if (l[i]<=b if d>0 else h[i]>=a): touch=i
            elif i>(flip if flip is not None else origin) and l[i]<=b and h[i]>=a:
                if (c[i]>b if d>0 else c[i]<a):
                    signals[i][kind,d]=(origin,a,b,flip)
                continue # a first touch spends the zone
            elif (c[i]<a if d>0 else c[i]>b):
                continue
            if i-touch<=200: live.append((kind,origin,d,a,b,flip,touch))
        zones=live
        if flipped: checks.append(i)
        if bull_rt[i] and c[i]>o[i]: signals[i]['BPR',1]=(None,None,None,None)
        if bear_rt[i] and c[i]<o[i]: signals[i]['BPR',-1]=(None,None,None,None)
    assert checks==[i for i,x in enumerate(flips) if x], checks
    return signals,raw

rt,raw=gaps()
def structure(w,continuation=False):
    hi=lo=None
    trend=0
    events={}
    for i in range(2*w,n):
        j=i-w
        if h[j]>=max(h[j-w:j]) and h[j]>max(h[j+1:i+1]): hi=h[j]
        if l[j]<=min(l[j-w:j]) and l[j]<min(l[j+1:i+1]): lo=l[j]
        d=0
        if hi is not None and c[i]>hi: d=1;hi=None
        elif lo is not None and c[i]<lo: d=-1;lo=None
        if d:
            events[i]=d if not continuation or d==trend else 0
            trend=d
    return events

def setup(kind,w=5,continuation=False):
    events=structure(w,continuation) if w else {}
    arm=0
    bos=None
    sig={}
    for i in range(start,n):
        if not w: # direct BPR
            arm=1 if c[i]>o[i] else -1
        if (kind,arm) in rt[i]:
            sig[i]=(arm,bos,*rt[i][kind,arm])
            arm=0
        if w and i in events:
            arm=events[i]
            bos=i
    return sig

def run(kind,w=5,continuation=False,next_open=False):
    sig=setup(kind,w,continuation)
    records=[]
    d=0
    closed=peak=dd=0
    def close(i,px,reason):
        nonlocal d,closed,peak,dd
        pnl=round(d*(px-entry)*5,2)
        closed+=pnl
        peak=max(peak,closed)
        dd=max(dd,peak-closed)
        records.append(dict(setup=kind if w else 'BPR direct',side='Long' if d==1 else 'Short',bos_bar=stamp(bos),gap_bar=stamp(origin),low=a,high=b,flip_bar=stamp(flip),retest_bar=stamp(k),entry_bar=stamp(e),entry=entry,stop=stop,target=target,exit_bar=stamp(i),exit_price=px,reason=reason,pnl_usd=pnl,cumulative_usd=closed))
        d=0
    for i in range(start,n):
        for phase in ['open','range','close']:
            if phase=='range':
                if not d: continue
                worst,best=(l[i],h[i]) if d>0 else (h[i],l[i])
                if d*(o[i]-stop)<=0: close(i,o[i],'Gap stop')
                elif d*(o[i]-target)>=0: close(i,o[i],'Gap target')
                else:
                    stop_hit=d*(worst-stop)<=0
                    tp_hit=d*(best-target)>=0
                    assert not (stop_hit and tp_hit)
                    if stop_hit: close(i,stop,'Stop')
                    elif tp_hit: close(i,target,'Target')
                    else: dd=max(dd,peak-(closed+d*(worst-entry)*5))
                continue
            if (phase=='open')!=next_open: continue
            j=i-int(next_open)
            if j not in sig or sig[j][0]==d: continue
            px=o[i] if next_open else c[i]
            if d: close(i,px,'Opposite')
            d,bos,origin,a,b,flip=sig[j]
            e,k,entry=i,j,px
            stop,target=tick(px*(1-.01*d)),tick(px*(1+.02*d))
    openpl=0
    if d:
        openpl=d*(c[-1]-entry)*5
        close(n-1,c[-1],'Open mark')
    done=[x['pnl_usd'] for x in records if x['reason']!='Open mark']
    win=[x for x in done if x>0]
    losses=[x for x in done if x<0]
    return dict(setup=kind if w else 'BPR direct',swing=w,continuation=continuation,fill='open' if next_open else 'close',signals=len(sig),trades=len(done),wins=len(win),losses=len(losses),win_rate=round(100*len(win)/len(done),2) if done else None,realized=sum(done),open_pl=openpl,total=closed,pf=round(sum(win)/-sum(losses),3) if losses else None,drawdown=dd),records

def export(name,items):
    with (root/name).open('w',newline='') as f:
        out=csv.DictWriter(f,fieldnames=list(items[0]))
        out.writeheader()
        out.writerows(items)
if __name__=='__main__':
    result=[]
    trades=[]
    for kind,w in [('FVG',5),('IFVG',5),('BPR',5),('BPR',0)]:
        stats,log=run(kind,w)
        print(stats,Counter(x['reason'] for x in log))
        result.append(stats)
        trades+=log
        if w:
            result.extend(run(kind,sw,cont,op)[0] for sw,cont,op in [(3,False,False),(10,False,False),(5,True,False),(5,False,True)])
    export('trades.csv',trades)
    export('sensitivity.csv',result)
