"""Reconcile the MES Deep Backtesting exports. All currency arithmetic uses cents."""
import csv,json
from datetime import datetime
from zoneinfo import ZoneInfo
from pathlib import Path
from collections import Counter,defaultdict
root=Path(__file__).resolve().parent
reports=json.loads((root/'runs.json').read_text())
def cents(x):return round(x*100)
def stamp(t):return datetime.fromtimestamp(t/1000,ZoneInfo('America/Los_Angeles')).isoformat(timespec='minutes')
def cash(x):return f'{x/100:.2f}'
def save(name,rows):
    with (root/name).open('w',newline='') as f:
        out=csv.DictWriter(f,fieldnames=list(rows[0]))
        out.writeheader()
        out.writerows(rows)
def fills(r):
    return [(x['entry']['time'],x['entry']['type'],x['entry']['price'],x['exit']['time'],x['exit']['price'],x['exit']['id'],cents(x['profit']['value'])) for x in r['trades']]
primary=reports['base']
for k in ['warm','repeat','final','reloaded','pinned']:
    assert fills(reports[k])==fills(primary)
tests=[]
for name,r in reports.items():
    p=r['params']
    assert r['tf']==2 and r['settings'][:4]==['CME_MINI:MES1!','2',1,'1700-1600']
    assert p['in_0']=='BPR with BOS' and p['in_1']==5 and p['in_2']==1766124000000 and p['in_3']==1797660000000
    assert [p['in_'+str(i)] for i in [5,6,7,8,9,10,11]]==[False,2,1,100000,1,'fixed',1]
    assert p['in_20']=='cash_per_contract' and p['in_21']==(0 if name=='gross' else .73)
    assert p['in_19']=={'gross':0,'noslip':0,'two':2}.get(name,1) and p['in_12']==(name!='next')
    assert r['settings'][-1].startswith('As traded')==(name!='adjusted')
    assert r['dates']['backtest']['from']<=p['in_2'] and r['dates']['backtest']['to']==1797631080000
    prior=p['in_2'];total=fees=wins=closed=0
    for j,x in enumerate(r['trades'],1):
        e,y=x['entry'],x['exit']
        op=x.get('isOpen',False)
        sign={'le':1,'se':-1}[e['type']]
        assert x['quantity']==1 and x['tradeNumber']==j and prior<=e['time']<=y['time']<p['in_3']
        prior=y['time']
        cost=cents(p['in_21'])
        assert cents(x['commission'])==cost*(1 if op else 2)
        fees+=cents(x['commission'])
        pnl=sign*cents(5*(y['price']-e['price']))-2*cost
        assert pnl==cents(x['profit']['value'])
        if op:
            assert j==len(r['trades']) and cents(r['open'])==pnl+2*cost
            total+=pnl+cost # mark without assuming a future exit commission
        else:
            total+=pnl;closed+=1;wins+=pnl>0
            assert total==cents(x['cumulativeProfit']['value'])
    m=r['all']
    assert (wins,closed,fees,total)==(m['numberOfWiningTrades'],m['totalTrades'],cents(m['commissionPaid']),cents(m['totalProfit']))
    tests.append(dict(run=name,closed_trades=closed,wins=wins,fees=cash(fees),total_pnl=cash(total),drawdown=cash(cents(r['maxDD'])),profit_factor=round(m['profitFactor'],6)))
assert len(primary['trades'])==len(reports['gross']['trades'])
log=[];months=defaultdict(Counter);reasons=Counter()
for x,g in zip(primary['trades'],reports['gross']['trades']):
    e,y=x['entry'],x['exit']
    direction=1 if e['type']=='le' else -1
    op=x.get('isOpen',False)
    reason='Open mark' if op else 'Reversal' if y['id'] in ('Long','Short') else 'Target' if g['profit']['value']>0 else 'Stop'
    reasons[reason]+=1
    for k in ('entry','exit'):
        assert (x[k]['time'],x[k]['id'])==(g[k]['time'],g[k]['id'])
    assert (e['price']-g['entry']['price'])*direction==.25
    assert (g['exit']['price']-y['price'])*direction==(.25 if reason in ('Stop','Reversal') else 0)
    slip=125 if reason in ('Open mark','Target') else 250
    fee=cents(x['commission']);raw=cents(g['profit']['value']);net=raw-slip-fee
    log.append(dict(id=x['tradeNumber'],side='long' if direction==1 else 'short',entry_bar_pt=stamp(e['time']),entry_fill=e['price'],exit_or_mark_bar_pt=stamp(y['time']),exit_or_mark_price=y['price'],reason=reason,before_costs=cash(raw),slippage=cash(slip),fees=cash(fee),after_costs=cash(net)))
    if not op:
        m=months[stamp(y['time'])[:7]]
        m.update(dict(closed=1,wins=int(net>0),gross=raw,slip=slip,fee=fee,net=net))
table=[];cum=0
for label,k in sorted(months.items()):
    cum+=k['net']
    table.append(dict(exit_month_pt=label,closed=k['closed'],wins=k['wins'],losses=k['closed']-k['wins'],win_pct=round(k['wins']*100/k['closed'],2),gross=cash(k['gross']),slippage=cash(k['slip']),commissions_and_fees=cash(k['fee']),net=cash(k['net']),cumulative_net=cash(cum)))
assert cum==3501 and len(table)==13 and cum+round(float(log[-1]['after_costs'])*100)==cents(primary['all']['totalProfit'])
save('trades.csv',log);save('monthly.csv',table);save('checks.csv',tests)
print('Verified',len(reports),'reports.',reasons)
