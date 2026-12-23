"""Module 1: loaders. FPL API (cached, throttled) and historical CSVs -> one row schema:
one row per player per fixture: season, gw, name, element, position, team, fixture,
was_home, kickoff_time, minutes, starts, total_points, goals_scored, assists, xg, xa, bps,
bonus, saves, yellow_cards, red_cards, own_goals, dc, value, xP."""
import json, time, hashlib
from pathlib import Path
import pandas as pd
import requests

BASE = "https://fantasy.premierleague.com/api/"
POS = {1: "GK", 2: "DEF", 3: "MID", 4: "FWD"}
STATS = ["minutes", "starts", "total_points", "goals_scored", "assists", "xg", "xa", "bps",
         "bonus", "saves", "yellow_cards", "red_cards", "own_goals", "dc"]
RENAME = {"expected_goals": "xg", "expected_assists": "xa", "defensive_contribution": "dc"}
KEEP = ["season", "gw", "name", "element", "position", "team", "fixture", "was_home",
        "kickoff_time", "value", "xP"] + STATS


class FPLClient:
    def __init__(self, cache_dir=".cache", sleep=0.5, retries=4, session=None):
        self.dir = Path(cache_dir); self.dir.mkdir(parents=True, exist_ok=True)
        self.sleep, self.retries = sleep, retries
        self.s = session or requests.Session()

    def get(self, path, ttl=3600):
        f = self.dir / (hashlib.sha1(path.encode()).hexdigest() + ".json")
        if f.exists() and time.time() - f.stat().st_mtime < ttl:
            return json.loads(f.read_text())
        err = None
        for i in range(self.retries):
            try:
                time.sleep(self.sleep)
                r = self.s.get(BASE + path, timeout=20, headers={"User-Agent": "vortex/2"})
                r.raise_for_status()
                data = r.json()
                f.write_text(json.dumps(data))
                return data
            except (requests.RequestException, ValueError) as e:
                err = e
                time.sleep(self.sleep * 2 ** i)
        raise RuntimeError(f"FPL API failed for {path}: {err}")

    def bootstrap(self): return self.get("bootstrap-static/")
    def fixtures(self): return self.get("fixtures/")
    def element_summary(self, i): return self.get(f"element-summary/{i}/", ttl=6 * 3600)
    def entry_history(self, e): return self.get(f"entry/{e}/history/")
    def picks(self, e, gw): return self.get(f"entry/{e}/event/{gw}/picks/")
    def transfers(self, e): return self.get(f"entry/{e}/transfers/")
    def live(self, gw): return self.get(f"event/{gw}/live/", ttl=120)
    def standings(self, page=1, league=314):
        return self.get(f"leagues-classic/{league}/standings/?page_standings={page}")


def _clean(d):
    d = d.rename(columns=RENAME)
    for c in STATS:
        d[c] = pd.to_numeric(d[c], errors="coerce") if c in d else 0.0
    if "xP" not in d:
        d["xP"] = float("nan")
    return d


def load_history(root, seasons):
    """root = vaastav 'data' folder. Past seasons only contain finished matches."""
    out = []
    for s in seasons:
        d = pd.read_csv(Path(root) / s / "gws" / "merged_gw.csv", low_memory=False)
        d["position"] = d.position.replace({"GKP": "GK"})
        d = d[d.position.isin(POS.values())].copy()   # drops assistant managers
        d["season"], d["gw"] = s, d["GW"]
        out.append(_clean(d)[KEEP])
    return pd.concat(out, ignore_index=True)


def load_live(client, season, horizon=6):
    """Current season from the API: played rows + empty rows for the next `horizon` GWs.
    Returns (rows, availability{name: P(available) for next GW}, next_gw)."""
    boot, fixtures = client.bootstrap(), client.fixtures()
    teams = {t["id"]: t["name"] for t in boot["teams"]}
    nxt = next((e["id"] for e in boot["events"] if e["is_next"]), None)
    if nxt is None:
        raise RuntimeError("No upcoming gameweek in bootstrap-static")
    rows, avail = [], {}
    for p in boot["elements"]:
        if p["element_type"] not in POS:
            continue
        name = f'{p["first_name"]} {p["second_name"]}'
        base = dict(season=season, name=name, element=p["id"], position=POS[p["element_type"]],
                    team=teams[p["team"]], value=p["now_cost"])
        c = p.get("chance_of_playing_next_round")
        avail[name] = c / 100 if c is not None else (1.0 if p["status"] == "a" else 0.0)
        hist = client.element_summary(p["id"])["history"]
        for h in hist:
            # team at the time of the match is derived from the fixture (handles transfers)
            fx = next(f for f in fixtures if f["id"] == h["fixture"])
            side = "team_h" if h["was_home"] else "team_a"
            rows.append({**h, **base, "team": teams[fx[side]], "gw": h["round"],
                         "value": h["value"], "xP": float("nan")})
        for f in fixtures:
            if f["event"] and nxt <= f["event"] < nxt + horizon and p["team"] in (f["team_h"], f["team_a"]):
                rows.append({**base, "gw": f["event"], "fixture": f["id"],
                             "was_home": f["team_h"] == p["team"], "kickoff_time": f["kickoff_time"],
                             "xP": float(p.get("ep_next") or "nan") if f["event"] == nxt else float("nan")})
    d = pd.DataFrame(rows)
    future = d.gw >= nxt
    d = _clean(d)
    d.loc[future, STATS] = float("nan")
    return d[KEEP], avail, nxt
