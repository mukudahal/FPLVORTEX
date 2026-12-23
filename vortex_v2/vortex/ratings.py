"""Team attack/defence strength from xG, home/away.
att_t = (S_xGF/L + k) / (n + k)          (>1 is a strong attack)
def_t = (S_xGA/L + k) / (n + k)          (>1 is a leaky defence)
lambda_team = L * att_team * def_opp * h,  h = H if home else 2 - H
L = league xG per team-match, H = home multiplier; both from earlier GWs only."""
import pandas as pd
from .features import _past

K, DECAY = 5.0, 0.93


def add_lambdas(d):
    d = d.copy()
    key = ["season", "fixture"]
    side = d.groupby(key + ["was_home"]).agg(team=("team", "first"), gw=("gw", "first"),
                                             xgf=("xg", lambda x: x.sum(min_count=1))).reset_index()
    opp = side.assign(was_home=~side.was_home.astype(bool))[key + ["was_home", "team", "xgf"]]
    side = side.merge(opp.rename(columns={"team": "opp", "xgf": "xga"}), on=key + ["was_home"])
    side = side.sort_values(["season", "gw", "fixture"]).reset_index(drop=True)

    per_gw = side.groupby(["season", "gw"]).xgf.agg(["sum", "count"])
    prev = per_gw.cumsum() - per_gw
    L = ((prev["sum"] + 1.4 * 40) / (prev["count"] + 40)).rename("L")
    side = side.join(L, on=["season", "gw"])

    played = side.xgf.notna().astype(float)
    side["done"] = side.xgf.notna()
    n = _past(side, side.team, played, DECAY)
    # unseen (promoted) teams start with a weak prior
    seen = set(side[side.season == side.season.min()].team)
    pa = side.team.map(lambda t: 1.0 if t in seen else 0.85)
    pdf = side.team.map(lambda t: 1.0 if t in seen else 1.15)
    side["att"] = (_past(side, side.team, side.xgf / side.L, DECAY) + K * pa) / (n + K)
    side["dfn"] = (_past(side, side.team, side.xga / side.L, DECAY) + K * pdf) / (n + K)

    o = side[key + ["was_home", "att", "dfn"]].assign(was_home=~side.was_home.astype(bool))
    side = side.merge(o.rename(columns={"att": "o_att", "dfn": "o_dfn"}), on=key + ["was_home"])
    h = side.was_home.astype(bool).map({True: 1.10, False: 0.90})
    side["lam_for"] = side.L * side.att * side.o_dfn * h
    side["lam_against"] = side.L * side.o_att * side.dfn * (2 - h)
    side["lg"] = side.L
    return d.merge(side[key + ["was_home", "lam_for", "lam_against", "lg", "att"]],
                   on=key + ["was_home"], how="left")
