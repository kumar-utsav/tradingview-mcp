from backtest import *
for k,w in [('FVG',5),('IFVG',5),('BPR',5),('BPR',0)]:
    result,log=run(k,w)
    file=('BPR with BOS' if w else 'BPR direct') if k=='BPR' else k
    tv=json.loads((root/'strategy-tester.json').read_text())['as_traded'][file]
    m=tv['metrics']['metrics']
    assert len(log)==len(tv['trades'])
    assert abs(m['max_drawdown']-result['drawdown'])<.01 and m['net_profit']==result['total']
    for a,b in zip(log,tv['trades']):
        assert a['entry']==b['e']['p'] and a['exit_price']==b['x']['p'] and a['pnl_usd']==b['tp']['v']
        assert a['entry_bar']==stamp(t.index(b['e']['tm']//1000)) and a['exit_bar']==stamp(t.index(b['x']['tm']//1000))
    print(file,'Matched',len(log))
