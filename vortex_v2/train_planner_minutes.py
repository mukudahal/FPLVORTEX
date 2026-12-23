"""Fit the supplied FactorMinutes base logit/ridge model on the read-only hub's
settled player-GW archive; export portable coefficients, not private source rows.
Run: python vortex_v2/train_planner_minutes.py /path/to/verified/archive output.json
Training deliberately ends GW10 2026/27, before frozen 12–16 evaluation.
Aggregated DGW rows are unsuitable for per-fixture minutes; exclude entire
weeks with any >90 minutes or >1 start. Price not present in archival contract;
constant zero in fitting and inference, not an invented player price.
"""
import json, sys
from pathlib import Path
import numpy as np
import pandas as pd
from vortex.minutes_model import FactorMinutes

def features(rows):
    # Exact decayed start/app/minute features from vortex.features; season-local IDs.
    out=[]
    for (season, ident), obs in sorted(rows.items()):
        n=start=app=nr=sr=nm=sm=ns=ss=0.
        for gw,m,st in sorted(obs):
            if gw>1 and n>0:
                out.append(dict(season=season,gw=gw,element=ident,minutes=m,starts=st,
                    start_rate=(start+.5)/(n+2), start_recent=(sr+.2)/(nr+1),
                    mins_rate=sm/max(1,nm),app_rate=(app+.5)/(n+2),
                    sixty_rate=(ss+1.7)/(ns+2),price=0.,n=n))
            n=1+.8*n; start=st+.8*start; app=(m>0)+.8*app
            nr=1+.4*nr; sr=st+.4*sr
            nm=1+.6*nm; sm=m/90+.6*sm
            ns=st+.9*ns; ss=(st==1 and m>=60)+.9*ss
    return pd.DataFrame(out)

def export_clf(c):
    return dict(intercept=float(c.m.intercept_[0]),coef=c.m.coef_[0].tolist(),
                mean=c.mu.tolist(),scale=c.sd.tolist())
def export_ridge(c):
    return dict(intercept=float(c.intercept_),coef=c.coef_.tolist())

def main(root, out):
    rows={}; skipped=[]; weeks=[]
    for file in sorted(Path(root).glob('*.json')):
        d=json.loads(file.read_text()); season=d['season'][:4]+'-'+d['season'][-2:]
        for w in d['weeks']:
            gw=w['gameweek']
            if season=='2026-27' and gw>10:continue
            raw=w['rows']
            if any((r[2] is not None and r[2]>90) or (r[3] is not None and r[3]>1) for r in raw):
                skipped.append([season,gw]);continue
            weeks.append([season,gw])
            for r in raw:
                m,s=r[2],r[3]
                if m is None or s is None or not (0<=m<=90 and s in (0,1)): continue
                rows.setdefault((season,r[0]),[]).append((gw,m,s))
    t=features(rows)
    m=FactorMinutes().fit(t)
    d=dict(schema=1, source='MY-FPL-DATA historical_data/fpl_core/player_gameweeks_268c38a',trainingCutoff='2026-27 GW10',
           implementation='vortex_v2 FactorMinutes logit/ridge (base, price disabled)',trainingRows=int(len(t)),trainingWeeks=weeks,excludedMultiFixtureWeeks=skipped,columns=m.cols,
           start=export_clf(m.start),sub=export_clf(m.sub),sixty=export_clf(m.q),startMinutes=export_ridge(m.ms),subMinutes=export_ridge(m.mb))
    Path(out).write_text(json.dumps(d,indent=2)+'\n')
    print('training rows',len(t),'weeks',len(weeks),'excluded',skipped)
if __name__=='__main__': main(*sys.argv[1:])
