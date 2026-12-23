from backtest import *
tr=[]
z=[]
mismatch=[]
for i in range(n):
    tr.append(max(h[i],c[i-1] if i else h[i])-min(l[i],c[i-1] if i else l[i]))
    if i<19:continue
    atr=mean(tr) if i==19 else (19*atr+tr[-1])/20
    d=1 if c[i-1]>o[i-1] else -1
    bot,top=(h[i-2],l[i]) if d==1 else (h[i],l[i-2])
    flags=[0]*4
    if abs(c[i-1]-o[i-1])>.3*(abs(c[i]-o[i])+abs(c[i-2]-o[i-2])) and max(abs(o[i]-c[i-1]),abs(o[i-1]-c[i-2]))<=atr*.5 and top-bot>atr*.16:
        for j,(side,a,b,state,last) in enumerate(z):
            if side==-d and state==1 and min(b,top)>max(a,bot):
                z[j]=[side,bot,top,2,i]
                flags[int(d<0)]=1
                break
        else:z.append([d,bot,top,0,i])
    live=[]
    for side,a,b,state,last in z:
        up=side==1
        if state==0:
            if (min(o[i],c[i])<a if up else max(o[i],c[i])>b):state=1
            if (l[i]<b if up else h[i]>a):last=i
        else:
            if (h[i]>a if up else l[i]<b):
                if state==2 and (c[i]<a if up else c[i]>b):flags[2+int(up)]=1
                last=i
            if (h[i]>b if up else l[i]<a):continue
        if i-last<=200:live.append([side,a,b,state,last])
    z=live
    if i>=start and flags!=rows[i][6:10]:mismatch.append([stamp(i),flags,rows[i][6:10]])
print('diffs',len(mismatch),mismatch[:5])

assert not mismatch
