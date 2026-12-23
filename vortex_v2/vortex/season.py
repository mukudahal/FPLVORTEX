"""Current-season rows from FPL-Core-Insights (played GWs) plus empty rows for future fixtures."""
from pathlib import Path
import numpy as np
import pandas as pd
from .competitions import SEASONS, team_names
from .data import KEEP, STATS

POS = {"Goalkeeper": "GK", "Defender": "DEF", "Midfielder": "MID", "Forward": "FWD"}


def current_rows(root, season, team_matches, minutes, snaps, horizon=6):
    base = Path(root) / SEASONS[season]
    players = pd.read_csv(base / "players.csv")
    codes, _ = team_names(root, season)
    players = players[players.position.isin(POS)].assign(
        team=lambda x: x.team_code.map(codes), position=lambda x: x.position.map(POS),
        name=lambda x: x.first_name + " " + x.second_name).rename(columns={"player_id": "element"})
    players = players[["element", "name", "team", "position"]]
    pl = team_matches[(team_matches.season == season) & (team_matches.tournament == "Premier League")]
    done = pl[pl.gf.notna()]
    last = int(done.gw.max())
    todo = pl[pl.gf.isna() & (pl.gw > last) & (pl.gw <= last + horizon)]
    fx = pd.concat([done, todo])[["team", "gw", "match_id", "home", "ko"]]
    d = players.merge(fx, on="team")
    m = minutes[minutes.season == season][["element", "match_id", "mins", "xg", "xa"]]
    d = d.merge(m, on=["element", "match_id"], how="left")
    gw_stats = []
    for g in range(1, last + 1):
        f = base / "By Gameweek" / f"GW{g}" / "player_gameweek_stats.csv"
        gw_stats.append(pd.read_csv(f).assign(gw=g))
    s = pd.concat(gw_stats).rename(columns={"id": "element", "event_points": "pts",
                                            "defensive_contribution": "dc"})
    cols = ["starts", "goals_scored", "assists", "bps", "bonus", "saves", "yellow_cards",
            "red_cards", "own_goals", "dc", "total_points"]
    d = d.merge(s[["element", "gw"] + cols], on=["element", "gw"], how="left")
    k = d.groupby(["element", "gw"]).match_id.transform("count")
    for c in cols:                         # split double gameweeks evenly
        d[c] = d[c].fillna(0) / k
    d["starts"] = ((d.starts >= 0.5) & (d.mins.fillna(0) > 0)).astype(int)
    d["minutes"], d["xg"], d["xa"] = d.mins.fillna(0), d.xg.fillna(0), d.xa.fillna(0)
    price = snaps[snaps.season == season][["element", "snap", "now_cost"]]
    d["snap"] = np.minimum(np.maximum(d.gw - 1, 1), last)
    d = d.merge(price, on=["element", "snap"], how="left").rename(columns={"now_cost": "value"})
    d["value"] = d.value * (10 if d.value.median() < 20 else 1)
    d["value"] = d.value.fillna(45)
    d.loc[d.gw > last, STATS] = np.nan
    d["season"], d["fixture"], d["was_home"], d["xP"] = season, d.match_id, d.home, np.nan
    d["kickoff_time"] = d.ko.astype(str)
    return d[KEEP], last
