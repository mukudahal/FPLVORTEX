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

def select_batch(ids,completed,failed,limit):
    pending=[i for i in ids if i not in completed]
    failures=set(failed)
    return ([i for i in pending if i not in failures]+[i for i in pending if i in failures])[:limit]

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--force",action="store_true")
    parser.add_argument("--batch-size",type=int,default=240)
    args=parser.parse_args()
    if not 1<=args.batch_size<=240:raise ValueError("batch size must be 1–240")
    config=json.loads((DATA/"cohort.json").read_text())
    boot=get("bootstrap-static/")
    events=boot["events"]
    season=f"{stamp(events[0]['deadline_time']).year}-{str(stamp(events[0]['deadline_time']).year+1)[-2:]}"
    if season!=config["season"]:raise ValueError("cohort season mismatch; approve a new cohort")
    state_path=DATA/"capture-status.json"
    previous=json.loads(state_path.read_text()) if state_path.exists() else {}
    ids=[int(m["id"]) for m in config["managers"]]
    if len(ids)!=len(set(ids)) or len(ids)<10:raise ValueError("invalid pinned cohort")
    idset=set(ids)
    tf=DATA/"top_transfers.csv";gf=DATA/"manager_gameweeks.csv";pf=DATA/"manager_profiles.csv"
    old_t,old_w,old_p=load_csv(tf),load_csv(gf),load_csv(pf)
    event=next_capture(events,datetime.now(timezone.utc),None,True)
    if not event:print("No passed FPL deadline.");return
    gw=int(event["id"]);deadline=stamp(event["deadline_time"])
    if not event.get("is_current") and not event.get("finished"):
        print("FPL has not opened the published gameweek yet.");return
    phase="settled" if event.get("finished") and event.get("data_checked") else "published"
    same_phase=previous.get("gameweek")==gw and previous.get("phase", "settled" if previous.get("settled") else "published")==phase
    observed={int(r["entry"]) for r in old_w if r["season"]==season and int(r["gw"])==gw and r["squad_ids"] and r["captain_id"] and int(r["entry"]) in idset}
    # Migrate the initial 66-row store without recapturing it. Later phase changes
    # start a new bounded settlement pass; published ownership remains available.
    if same_phase:
        completed=set(map(int,previous.get("completedIds",list(observed)))) & observed
        failures=previous.get("failed",[])
    else:completed=set();failures=[]
    batch=select_batch(ids,completed,failures,args.batch_size)
    if not batch:
        print("All pinned managers captured in this phase; no change.");return
    print(f"GW{gw} {phase}: {len(completed)}/{len(ids)} captured; fetching next {len(batch)}",flush=True)
    elements={p["id"]:p["web_name"] for p in boot["elements"]}
    transfers=[];weeks=[];profiles=[];failed=[]
    def one(entry):
        try:return entry,capture_manager(entry,season,gw,deadline,elements),None
        except (OSError,ValueError,KeyError,TypeError) as e:return entry,None,type(e).__name__
    with ThreadPoolExecutor(max_workers=6) as executor:
        for entry,result,error in executor.map(one,batch):
            if error:
                print(f"Unavailable entry {entry}: {error}",flush=True);failed.append(entry);continue
            t,w,p=result
            transfers+=t;weeks+=w;profiles.append(p)
            print(f"Verified entry {entry} ({len(profiles)}/{len(batch)})",flush=True)
    if not profiles:raise RuntimeError("No verified manager data; preserve previous data")
    all_transfers=merge_rows(old_t,transfers,["season","entry","gw","time","out_id","in_id"])
    all_weeks=merge_gameweeks(old_w,weeks)
    all_profiles=merge_rows(old_p,profiles,["season","entry"])
    write_csv(tf,all_transfers,TRANSFER_FIELDS);write_csv(gf,all_weeks,GW_FIELDS);write_csv(pf,all_profiles,PROFILE_FIELDS)
    completed|={int(p["entry"]) for p in profiles}
    # Aggregate the entire verified sample, never just the most recent batch.
    latest=[r for r in all_weeks if r["season"]==season and int(r["gw"])==gw and r["squad_ids"] and int(r["entry"]) in idset]
    captured={int(r["entry"]) for r in latest}
    current=[r for r in all_transfers if r["season"]==season and int(r["gw"])==gw and int(r["entry"]) in captured]
    def flow(rows,field):return [{"playerId":i,"player":elements.get(i,f"Player {i}"),"count":n} for i,n in Counter(int(r[field]) for r in rows).most_common(10)]
    held=Counter(int(pid) for r in latest for pid in str(r["squad_ids"]).split())
    ownership=[{"playerId":pid,"player":elements.get(pid,f"Player {pid}"),"managers":n,"ownershipPct":round(100*n/len(latest),2)} for pid,n in held.most_common()] if latest else []
    all_proven={int(p["entry"]) for p in all_profiles if int(p["repeat_top10k"])}
    known=all_proven & captured
    chip_counts=Counter(r.get("chip") or "none" for r in latest)
    remaining=(set(map(int,failures))|set(failed))-completed
    status=dict(season=season,gameweek=gw,deadline=event["deadline_time"],checkedAt=datetime.now(timezone.utc).isoformat(),expected=len(ids),captured=len(captured),phase=phase,phaseCaptured=len(completed),completedIds=sorted(completed),failed=sorted(remaining),completeGameweek=gw if len(completed)==len(ids) else None,settled=phase=="settled" and len(completed)==len(ids),mostBought=flow(current,"in_id"),mostSold=flow(current,"out_id"),squadOwnership=ownership,chipCounts=dict(chip_counts),captains=[{"playerId":i,"player":elements.get(i,f"Player {i}"),"count":n} for i,n in Counter(int(r["captain_id"]) for r in latest if r["captain_id"]).most_common()],repeatTop10k=len(known))
    proven_moves=[r for r in current if int(r["entry"]) in known]
    normal=[w for w in all_weeks if w["season"]==season and int(w["entry"]) in captured and int(w["gw"])>1 and w["chip"] not in ("wildcard","freehit","free_hit")]
    def summary(rows):return {"observations":len(rows),"rolls":sum(int(r["transfers"] or 0)==0 for r in rows),"hitWeeks":sum(int(r["hit_cost"] or 0)>0 for r in rows),"hitPointsPaid":sum(int(r["hit_cost"] or 0) for r in rows)}
    status["provenMostBought"]=flow(proven_moves,"in_id");status["provenMostSold"]=flow(proven_moves,"out_id")
    status["normalDecisionHistory"]=summary(normal);status["provenDecisionHistory"]=summary([r for r in normal if int(r["entry"]) in known]);status["hitRoi"]=None
    atomic_json(state_path,status)
    print(json.dumps(status,indent=2))
    if len(completed)<len(ids):print(f"Partial {phase} coverage: {len(completed)}/{len(ids)}. Next scheduled batch resumes; absent managers are not counted as rolls.")

if __name__=="__main__":main()
