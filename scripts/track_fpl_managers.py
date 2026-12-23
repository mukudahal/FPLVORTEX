"""Capture only published official FPL team decisions, with immutable-key deduplication."""
from __future__ import annotations
import argparse, csv, json, time, urllib.request, urllib.error, tempfile, os, threading
from concurrent.futures import ThreadPoolExecutor
from collections import Counter
from datetime import datetime, timezone, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data/fpl-managers"
BASE = "https://fantasy.premierleague.com/api/"
TRANSFER_FIELDS = ["season","entry","gw","time","out_id","in_id","out_price_tenths","in_price_tenths"]
GW_FIELDS = ["season","entry","gw","points","rank","overall_rank","transfers","hit_cost","chip","captain_id","vice_id","squad_ids","bank_tenths","value_tenths"]
PROFILE_FIELDS = ["season","entry","past_seasons","past_top10k_finishes","repeat_top10k"]

_request_lock=threading.Lock()
_next_request=0.0
def rate_limit():
    global _next_request
    with _request_lock:
        time.sleep(max(0,_next_request-time.monotonic()))
        _next_request=time.monotonic()+.5

def get(path):
    if not path or path.startswith(("http", "/")) or ".." in path:
        raise ValueError("invalid official API path")
    for attempt in range(3):
        try:
            rate_limit()
            req=urllib.request.Request(BASE+path,headers={"User-Agent":"FPLVORTEX public-data tracker","Accept":"application/json"})
            with urllib.request.urlopen(req,timeout=12) as r:
                data=json.load(r)
            return data
        except (OSError, ValueError, urllib.error.URLError):
            if attempt==2: raise
            time.sleep(2**attempt)
    raise AssertionError("unreachable")

def stamp(value):
    return datetime.fromisoformat(value.replace("Z","+00:00")).astimezone(timezone.utc)

def next_capture(events, now, previous, force=False):
    passed=[e for e in events if stamp(e["deadline_time"])<=now]
    if not passed:return None
    event=max(passed,key=lambda e:stamp(e["deadline_time"]))
    gw=int(event["id"])
    if not 1<=gw<=38:raise ValueError("invalid gameweek")
    recent=now-stamp(event["deadline_time"])<=timedelta(hours=3)
    # Retry an incomplete or missed deadline until the next one passes.
    return event if force or recent or previous is None or previous<gw else None

def key(row, columns):
    return tuple(str(row[c]) for c in columns)

def merge_rows(old,new,keys):
    rows={key(r,keys):r for r in old}
    for r in new:rows[key(r,keys)]=r
    return [rows[k] for k in sorted(rows,key=lambda k:tuple(str(x).zfill(15) if str(x).isdigit() else str(x) for x in k))]

def load_csv(path):
    if not path.exists():return []
    with path.open(newline="",encoding="utf8") as f:return list(csv.DictReader(f))

def atomic_json(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile("w",encoding="utf8",dir=path.parent,delete=False) as f:
        json.dump(value,f,indent=2,ensure_ascii=False);f.write("\n"); name=f.name
    os.replace(name,path)

def write_csv(path,rows,fields):
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile("w",newline="",encoding="utf8",dir=path.parent,delete=False) as f:
        w=csv.DictWriter(f,fieldnames=fields,extrasaction="raise",lineterminator="\n")
        w.writeheader();w.writerows(rows); name=f.name
    os.replace(name,path)

def capture_manager(entry, season, gw, deadline, elements):
    history=get(f"entry/{entry}/history/")
    transfers=get(f"entry/{entry}/transfers/")
    picks=get(f"entry/{entry}/event/{gw}/picks/")
    if not isinstance(transfers,list) or not isinstance(history.get("current"),list):
        raise ValueError("unexpected manager payload")
    if picks.get("entry_history",{}).get("event")!=gw:
        raise ValueError("picks are not published for target deadline")
    squad=picks.get("picks",[])
    ids=[p["element"] for p in squad]
    if len(ids)!=15 or len(set(ids))!=15 or any(p not in elements for p in ids):raise ValueError("invalid squad")
    captain=[p["element"] for p in squad if p.get("is_captain")]
    vice=[p["element"] for p in squad if p.get("is_vice_captain")]
    if len(captain)!=1 or len(vice)!=1 or captain==vice:raise ValueError("invalid captaincy")
    tr=[]
    for t in transfers:
        event=int(t["event"])
        # Upcoming private moves are never accepted even if returned unexpectedly.
        if event<1 or event>gw or stamp(t["time"])>deadline:continue
        if int(t["element_out"])<=0 or int(t["element_in"])<=0:raise ValueError("invalid player ID")
        tr.append(dict(season=season,entry=entry,gw=event,time=t["time"],out_id=t["element_out"],in_id=t["element_in"],out_price_tenths=t["element_out_cost"],in_price_tenths=t["element_in_cost"]))
    chips={c["event"]:c["name"] for c in history.get("chips",[]) if int(c["event"])<=gw}
    rows=[]
    for h in history["current"]:
        event=int(h["event"])
        if not 1<=event<=gw:continue
        # Older captain and squad observations remain unknown until actual picks are read.
        rows.append(dict(season=season,entry=entry,gw=event,points=h.get("points"),rank=h.get("rank"),overall_rank=h.get("overall_rank"),transfers=h.get("event_transfers"),hit_cost=h.get("event_transfers_cost"),chip=chips.get(event,""),captain_id=captain[0] if event==gw else "",vice_id=vice[0] if event==gw else "",squad_ids=" ".join(map(str,ids)) if event==gw else "",bank_tenths=h.get("bank"),value_tenths=h.get("value")))
    # Current published XI may appear before history during FPL updating; fail closed and retry.
    if not any(r["gw"]==gw for r in rows):raise ValueError("gameweek history is not yet published")
    past=history.get("past",[])
    top10=sum(1 for p in past if isinstance(p.get("rank"),int) and 0<p["rank"]<=10000)
    prof=dict(season=season,entry=entry,past_seasons=len(past),past_top10k_finishes=top10,repeat_top10k=int(top10>=2))
    return tr,rows,prof

def merge_gameweeks(old,new):
    by={key(r,["season","entry","gw"]):r for r in old}
    for r in new:
        k=key(r,["season","entry","gw"]); prior=by.get(k,{})
        r=dict(r)
        for field in ("captain_id","vice_id","squad_ids"):
            if not r[field] and prior.get(field):r[field]=prior[field]
        by[k]=r
    return merge_rows([],list(by.values()),["season","entry","gw"])

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--force",action="store_true")
    args=parser.parse_args()
    config=json.loads((DATA/"cohort.json").read_text())
    boot=get("bootstrap-static/")
    events=boot["events"]
    season=f"{stamp(events[0]['deadline_time']).year}-{str(stamp(events[0]['deadline_time']).year+1)[-2:]}"
    if season!=config["season"]:raise ValueError("cohort season mismatch; approve a new cohort")
    state_path=DATA/"capture-status.json"
    previous=json.loads(state_path.read_text()) if state_path.exists() else {}
    event=next_capture(events,datetime.now(timezone.utc),previous.get("completeGameweek"),args.force)
    if not event and previous.get("completeGameweek") and not previous.get("settled"):
        finished=next((e for e in events if e["id"]==previous["completeGameweek"] and e.get("finished") and e.get("data_checked")),None)
        if finished:event=finished
    if not event:
        print("No new or recent FPL deadline; skipping.");return
    gw=int(event["id"]);deadline=stamp(event["deadline_time"])
    # During maintenance the clock alone is insufficient: public picks are checked.
    if boot.get("events") and not event.get("is_current") and not event.get("finished"):
        print("FPL has not opened the published gameweek yet.");return
    elements={p["id"]:p["web_name"] for p in boot["elements"]}
    transfers=[];weeks=[];profiles=[];failed=[]
    ids=[int(m["id"]) for m in config["managers"]]
    if len(ids)!=len(set(ids)) or len(ids)<10:raise ValueError("invalid pinned cohort")
    def one(entry):
        try:return entry,capture_manager(entry,season,gw,deadline,elements),None
        except (OSError,ValueError,KeyError,TypeError) as e:return entry,None,type(e).__name__
    with ThreadPoolExecutor(max_workers=6) as executor:
        for entry,result,error in executor.map(one,ids):
            if error:
                print(f"Unavailable entry {entry}: {error}",flush=True);failed.append(entry);continue
            t,w,p=result
            transfers+=t;weeks+=w;profiles.append(p)
            print(f"Verified entry {entry} ({len(profiles)}/{len(ids)})",flush=True)
    if not profiles:raise RuntimeError("No verified manager data; preserve previous data")
    tf=DATA/"top_transfers.csv";gf=DATA/"manager_gameweeks.csv";pf=DATA/"manager_profiles.csv"
    all_transfers=merge_rows(load_csv(tf),transfers,["season","entry","gw","time","out_id","in_id"])
    all_weeks=merge_gameweeks(load_csv(gf),weeks)
    all_profiles=merge_rows(load_csv(pf),profiles,["season","entry"])
    write_csv(tf,all_transfers,TRANSFER_FIELDS);write_csv(gf,all_weeks,GW_FIELDS);write_csv(pf,all_profiles,PROFILE_FIELDS)
    current=[r for r in transfers if r["gw"]==gw]
    def flow(field):return [{"playerId":i,"player":elements.get(i,f"Player {i}"),"count":n} for i,n in Counter(r[field] for r in current).most_common(10)]
    latest=[r for r in weeks if r["gw"]==gw]
    held=Counter(int(pid) for r in latest for pid in str(r["squad_ids"]).split())
    ownership=[{"playerId":pid,"player":elements.get(pid,f"Player {pid}"),"managers":n,"ownershipPct":round(100*n/len(latest),2)} for pid,n in held.most_common(20)] if latest else []
    status=dict(season=season,gameweek=gw,deadline=event["deadline_time"],checkedAt=datetime.now(timezone.utc).isoformat(),expected=len(ids),captured=len(profiles),failed=failed,completeGameweek=gw if not failed else previous.get("completeGameweek"),settled=bool(event.get("finished") and event.get("data_checked")),mostBought=flow("in_id"),mostSold=flow("out_id"),squadOwnership=ownership,captains=[{"playerId":i,"player":elements.get(i,f"Player {i}"),"count":n} for i,n in Counter(r["captain_id"] for r in latest if r["captain_id"]).most_common()],repeatTop10k=sum(p["repeat_top10k"] for p in profiles))
    proven_ids={p["entry"] for p in profiles if p["repeat_top10k"]}
    proven_moves=[r for r in current if r["entry"] in proven_ids]
    def proven_flow(field):return [{"playerId":i,"player":elements.get(i,f"Player {i}"),"count":n} for i,n in Counter(r[field] for r in proven_moves).most_common(10)]
    normal=[w for w in weeks if w["gw"]>1 and w["chip"] not in ("wildcard","freehit","free_hit")]
    normal_proven=[w for w in normal if w["entry"] in proven_ids]
    def summary(rows):
        return {"observations":len(rows),"rolls":sum(int(r["transfers"] or 0)==0 for r in rows),"hitWeeks":sum(int(r["hit_cost"] or 0)>0 for r in rows),"hitPointsPaid":sum(int(r["hit_cost"] or 0) for r in rows)}
    status["provenMostBought"]=proven_flow("in_id");status["provenMostSold"]=proven_flow("out_id")
    status["normalDecisionHistory"]=summary(normal);status["provenDecisionHistory"]=summary(normal_proven)
    status["hitRoi"]=None # transfer counterfactuals need actual frozen lineups, not raw player scores
    atomic_json(state_path,status)
    print(json.dumps(status,indent=2))
    if failed:print("Partial coverage; next scheduled capture will retry. No missing manager is treated as a roll.")

if __name__=="__main__":main()
