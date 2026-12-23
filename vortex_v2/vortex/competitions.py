"""Module 5: all-competition matches and minutes (FPL-Core-Insights), congestion flags.
Public source: github.com/olbauday/FPL-Core-Insights. Data exists from 2025-26.
euro_before: European tie in [ko-4.5d, ko); euro_after: (ko, ko+4.5d]; cup_3d: domestic cup within 3.5d."""
from pathlib import Path
import numpy as np
import pandas as pd

SEASONS = {"2025-26": "2025-2026", "2026-27": "2026-2027"}
EUROPE = {"Champions League", "Europa League", "Conference League"}
CUPS = {"FA Cup", "EFL Cup", "Community Shield", "Uefa Super Cup"}


def team_names(root, season):
    t = pd.read_csv(Path(root) / SEASONS[season] / "teams.csv")
    return dict(zip(t.code, t.name)), dict(zip(t.id, t.name))


def load_matches(root, seasons=("2025-26", "2026-27")):
    """Returns (team_matches[season,team,ko,tournament,match_id,home,gf,ga],
    minutes[season,element,ko,mins,xg,xa,match_id,tournament])."""
    tm, pm = [], []
    for s in seasons:
        codes, _ = team_names(root, s)
        for comp in (Path(root) / SEASONS[s] / "By Tournament").iterdir():
            if comp.name == "Friendlies":
                continue
            for gw in comp.glob("GW*"):
                if not (gw / "matches.csv").exists():
                    continue
                m = pd.read_csv(gw / "matches.csv")
                if m.empty:
                    continue
                m["ko"] = pd.to_datetime(m.kickoff_time, utc=True, format="mixed")
                for side, other, home in [("home", "away", True), ("away", "home", False)]:
                    tm.append(pd.DataFrame({
                        "season": s, "team": m[f"{side}_team"].map(codes), "ko": m.ko, "tournament": comp.name,
                        "match_id": m.match_id, "home": home, "gf": m[f"{side}_score"], "ga": m[f"{other}_score"],
                        "gw": int(gw.name[2:])}))
                f = gw / "playermatchstats.csv"
                if f.exists():
                    p = pd.read_csv(f)
                    if len(p):
                        p = p.merge(m[["match_id", "ko"]], on="match_id")
                        pm.append(pd.DataFrame({"season": s, "element": p.player_id, "ko": p.ko,
                                                "mins": p.minutes_played, "xg": p.get("xg"), "xa": p.get("xa"),
                                                "match_id": p.match_id, "tournament": comp.name}))
    t = pd.concat(tm).dropna(subset=["team", "ko"]).drop_duplicates(["team", "match_id"])
    p = pd.concat(pm).drop_duplicates(["element", "match_id"])
    return t.sort_values("ko"), p.sort_values("ko")


def add_competition_features(d, team_matches):
    """d needs season, team, ko, deadline. Only the published schedule and past matches are used."""
    day = np.timedelta64(1, "D")
    sched = {k: (g.ko.dt.tz_convert(None).to_numpy(), g.tournament.to_numpy())
             for k, g in team_matches.groupby(["season", "team"])}
    rows = {}
    for s, team, ko, dl in d[["season", "team", "ko", "deadline"]].drop_duplicates().itertuples(index=False):
        times, comp = sched.get((s, team), (np.array([], "datetime64[ns]"), np.array([])))
        k, cut = np.datetime64(ko.tz_convert(None)), np.datetime64(dl.tz_convert(None))
        diff = (times - k) / day
        eu, cup = np.isin(comp, list(EUROPE)), np.isin(comp, list(CUPS))
        past = times[times < cut]
        rows[(s, team, ko)] = (
            min((k - past[-1]) / day, 14.0) if len(past) else 14.0,
            int(((past >= cut - 21 * day)).sum()),
            int((eu & (diff < -0.1) & (diff >= -4.5)).any()),
            int((eu & (diff > 0.1) & (diff <= 4.5)).any()),
            int((cup & (np.abs(diff) > 0.1) & (np.abs(diff) <= 3.5)).any()))
    cols = ["rest_days", "n21", "euro_before", "euro_after", "cup_3d"]
    vals = [rows[k] for k in zip(d.season, d.team, d.ko)]
    return d.assign(**{c: [v[i] for v in vals] for i, c in enumerate(cols)})
