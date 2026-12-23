"""python -m vortex.cli backtest | predict"""
import argparse
import pandas as pd
import yaml
from . import backtest as bt
from .data import FPLClient, load_history, load_live
from .features import build
from .ratings import add_lambdas
from .minutes import MinutesModel
from .xpts import XPtsModel, per_gameweek

PAST = ["2023-24", "2024-25", "2025-26"]


def run_backtest(cfg):
    d = add_lambdas(build(load_history(cfg["history_dir"], PAST + ["2026-27"])))
    p = bt.rolling(d, PAST[1:] + ["2026-27"], variants=tuple(bt.VARIANTS))
    likely = p[p.start_rate > 0.4]   # known before the deadline
    for label, q in [("ALL PLAYERS", p), ("LIKELY STARTERS", likely)]:
        print("\n" + label)
        cols = {v: "pred_" + v for v in bt.VARIANTS} | {"form_last5": "form", "fpl_xP*": "xP"}
        print(pd.DataFrame({k: bt.metrics(q, c) for k, c in cols.items()}).T.round(4))
    print("\nBY POSITION (likely starters)\n", pd.DataFrame(
        {k: bt.metrics(q, "pred_full") for k, q in likely.groupby("position")}).T.round(3))
    print("\nBY SEASON (likely starters)\n", pd.DataFrame(
        {k: bt.metrics(q, "pred_full") for k, q in likely.groupby("season")}).T.round(3))
    for name, prob, y in [("P(start)", p.p_start, p.starts == 1),
                          ("P(60+)", p.p60, p.minutes >= 60),
                          ("P(clean sheet)", likely[likely.minutes >= 60].p_cs,
                           None)]:
        if y is None:   # team-level: one row per team-match
            t = p.drop_duplicates(["season", "fixture", "was_home"])
            gf = p.groupby(["season", "fixture", "was_home"]).goals_scored.sum()
            og = p.groupby(["season", "fixture", "was_home"]).own_goals.sum()
            y = pd.Series([(gf.get((r.season, r.fixture, not r.was_home), 0)
                            + og.get((r.season, r.fixture, r.was_home), 0)) == 0
                           for r in t.itertuples()], index=t.index)
            prob = t.p_cs
        print(f"\n{name}", {k: round(float(v), 4) for k, v in bt.brier(prob, y).items()})
        print(bt.reliability(prob, y).round(3).to_string())
    p.to_csv("backtest_predictions.csv.gz", index=False)


def run_predict(cfg, players):
    hist = load_history(cfg["history_dir"], PAST)
    client = FPLClient(cfg["cache_dir"], cfg["sleep_seconds"])
    live, avail, nxt = load_live(client, "2026-27", cfg["horizon"])
    d = add_lambdas(build(pd.concat([hist, live], ignore_index=True)))
    train = d[d.minutes.notna() & (d.n > 0)]
    mm = MinutesModel().fit(train)
    xm = XPtsModel().fit(mm.predict(train))
    fut = d[d.minutes.isna()]
    # news flag fades: a_h = 1 - (1 - a_next) * 0.5**(gw - next)
    a = [1 - (1 - avail.get(r.name, 1)) * 0.5 ** (r.gw - nxt) for r in fut[["name", "gw"]].itertuples(index=False)]
    pred = xm.predict(mm.predict(fut, a))
    t = per_gameweek(pred, gws=range(nxt, nxt + cfg["horizon"]))
    t["total"] = t.sum(axis=1)
    if players:
        t = t[t.index.str.contains("|".join(players), case=False)]
    print(t.sort_values("total", ascending=False).head(30).round(2).to_string())
    pred.to_csv("predictions.csv", index=False)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["backtest", "predict"])
    ap.add_argument("--config", default="config.yaml")
    ap.add_argument("--players", nargs="*")
    a = ap.parse_args()
    with open(a.config) as f:
        cfg = yaml.safe_load(f)
    run_backtest(cfg) if a.cmd == "backtest" else run_predict(cfg, a.players)


if __name__ == "__main__":
    main()
