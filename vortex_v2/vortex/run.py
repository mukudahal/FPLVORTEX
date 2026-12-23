"""python -m vortex.run ablation | predict [names] | snapshot"""
import sys
import numpy as np
import pandas as pd
import yaml
from . import backtest as bt
from .availability import load_snapshots, recovery_table, future_availability, save_snapshot
from .competitions import load_matches
from .data import load_history
from .features import build, assemble
from .minutes_model import FactorMinutes, GROUPS
from .price_model import PriceModel, table, price_value
from .ratings import add_lambdas
from .season import current_rows
from .suspensions import p_ban_next, future_ban_prob
from .xpts import XPtsModel

ALL = list(GROUPS)


def panel(cfg):
    f = cfg["factors"]
    snaps = load_snapshots(f["ci_dir"])
    tm, mins = load_matches(f["ci_dir"])
    cur, last = current_rows(f["ci_dir"], "2026-27", tm, mins, snaps, cfg["horizon"])
    hist = load_history(cfg["history_dir"], ["2023-24", "2024-25", "2025-26"])
    d = add_lambdas(build(pd.concat([hist, cur], ignore_index=True)))
    return assemble(d, snaps, tm, mins, f), snaps, last


def apply_absences(p, absences):
    for a in absences:
        m = (p.name == a["name"]) & p.gw.between(a["from_gw"], a["to_gw"])
        p.loc[m, ["p_avail", "p_start", "p_play", "p60", "emins", "sd_mins"]] = 0
    return p


def ablation(cfg, step=4, incremental=False):
    d, _, last = panel(cfg)
    d = d[d.minutes.notna()]
    if incremental:   # does each factor still help once availability is in?
        A = "availability"
        variants = {"base": ([A], "logit"), **{g: ([A, g], "logit") for g in ALL if g != A}}
    else:
        variants = {"base": ([], "logit"), **{g: ([g], "logit") for g in ALL},
                    "all": (ALL, "logit"), "all_gbm_iso": (ALL, "gbm")}
    tests = [("2025-26", g) for g in range(8, 39)] + [("2026-27", g) for g in range(2, last + 1)]
    out = {v: [] for v in variants}
    for i in range(0, len(tests), step):
        s0, g0 = tests[i]
        train = d[((d.season < s0) | ((d.season == s0) & (d.gw < g0))) & (d.n > 0)]
        block = pd.DataFrame(tests[i:i + step], columns=["season", "gw"])
        test = d.merge(block, on=["season", "gw"])
        for v, (groups, kind) in variants.items():
            mm = FactorMinutes(groups, kind).fit(train)
            xm = XPtsModel().fit(mm.predict(train))
            out[v].append(xm.predict(mm.predict(test)))
    out = {v: pd.concat(x, ignore_index=True) for v, x in out.items()}
    rng = np.random.default_rng(0)
    base = out["base"]

    def per_gw(p):
        g = p.groupby(["season", "gw", "element"]).agg(y=("total_points", "sum"), f=("xpts", "sum"))
        sq = ((g.f - g.y) ** 2).groupby(level=["season", "gw"]).agg(["sum", "count"])
        br = ((p.p_start - (p.starts == 1)) ** 2).groupby([p.season, p.gw]).agg(["sum", "count"])
        return g, sq.to_numpy(), br.to_numpy()

    _, sq0, br0 = per_gw(base)
    idx = rng.integers(0, len(sq0), (3000, len(sq0)))
    rows = {}
    for v, p in out.items():
        g, sq, br = per_gw(p)
        rmse = lambda a: np.sqrt(a[idx, 0].sum(1) / a[idx, 1].sum(1))
        brier = lambda a: a[idx, 0].sum(1) / a[idx, 1].sum(1)
        rel = bt.reliability(p.p_start, p.starts == 1)
        d_r, d_b = rmse(sq) - rmse(sq0), brier(br) - brier(br0)
        rows[v] = {"rmse": np.sqrt(((g.f - g.y) ** 2).mean()), "mae": (g.f - g.y).abs().mean(),
                   "brier_start": ((p.p_start - (p.starts == 1)) ** 2).mean(),
                   "brier_60": ((p.p60 - (p.minutes >= 60)) ** 2).mean(),
                   "ece_start": (rel.n * (rel.pred - rel.obs).abs()).sum() / rel.n.sum(),
                   "dRMSE_hi95": np.percentile(d_r, 97.5), "dBrier_hi95": np.percentile(d_b, 97.5)}
    print(f"test player-fixtures={len(base)} gameweeks={len(sq0)}")
    print(pd.DataFrame(rows).T.round(5).to_string())
    keep = [g for g in ALL if g in rows and (rows[g]["dRMSE_hi95"] < 0 or rows[g]["dBrier_hi95"] < 0)]
    print("KEEP:", keep)
    # set-piece boost: actual/expected ratio for takers vs others, out of sample
    for col, got, exp in [("penalties_order", "goals_scored", "eg"),
                          ("corners_and_indirect_freekicks_order", "assists", "ea")]:
        m = base[col] == 1
        print(col, "actual/expected takers", round(base[m][got].sum() / base[m][exp].sum(), 3),
              "others", round(base[~m][got].sum() / base[~m][exp].sum(), 3), "n", int(m.sum()))


def reason(r):
    out = []
    if r.chance < 1:
        out.append(f"flag {int(r.chance * 100)}%")
    if isinstance(r.news, str) and r.news:
        out.append(r.news[:45])
    if r.banned:
        out.append("suspended")
    if r.one_short:
        out.append(f"{int(r.yellows)} yellows, one from ban")
    if r.returning:
        out.append("just back from absence")
    if r.euro_before:
        out.append("Europe just before")
    if r.euro_after:
        out.append("Europe just after")
    if r.n21 >= 6:
        out.append(f"{int(r.n21)} team games in 21d")
    if r.p_start < 0.6 and not out:
        out.append("low recent start rate")
    return "; ".join(out) or "no flags"


def predict(cfg, names):
    f = cfg["factors"]
    d, snaps, last = panel(cfg)
    train = d[d.minutes.notna() & (d.n > 0)]
    fut = d[d.minutes.isna()].copy()
    res = {}
    for label, groups in [("adj", f["enabled"]), ("raw", [])]:
        mm = FactorMinutes(groups).fit(train)
        xm = XPtsModel().fit(mm.predict(train))
        a = None
        if "availability" in groups:
            a = future_availability(fut, recovery_table(train, cfg["horizon"]), last + 1)
        q = mm.predict(fut, a)
        if label == "adj":
            q.loc[(q.banned == 1) & (q.gw == last + 1), ["p_avail", "p_start", "p_play", "p60", "emins", "sd_mins"]] = 0
            q = apply_absences(q, f["absences"])
        res[label] = xm.predict(q)
    p = res["adj"]
    p["xpts_raw"] = res["raw"].xpts
    p["p_ban_next"] = p_ban_next(p.one_short, p.yellow_cards90, p.emins, f["referee_card_multiplier"])
    card = 1 - np.exp(-p.yellow_cards90 * p.emins / 90 * f["referee_card_multiplier"])
    p["p_ban_later"] = future_ban_prob(p.one_short, card, p.gw - last - 1, p.gw)
    p["xpts"] *= 1 - p.p_ban_later
    p["reason"] = [reason(r) for r in p.itertuples()]
    p.to_csv("predictions_factors.csv", index=False)
    nxt = p[p.gw == last + 1].groupby("name").first()
    tot = p.groupby("name")[["xpts", "xpts_raw"]].sum()
    pm = table(snaps, f["total_managers"])
    model = PriceModel().fit(pm)
    now = model.predict(pm[(pm.season == "2026-27") & (pm.snap == last)]).set_index("element")
    for n in names:
        hit = [x for x in nxt.index if n.lower() in x.lower()]
        for x in hit:
            r, e = nxt.loc[x], nxt.loc[x].element
            pr = now.loc[e] if e in now.index else None
            price = "" if pr is None else (
                f" P(rise)={pr.p_rise:.2f} P(fall)={pr.p_fall:.2f} value={price_value(pr.p_rise, pr.p_fall, pr.now_cost, pr.now_cost, f['v_M_points_per_0_1m']):+.3f}")
            print(f"{x}: avail={r.p_avail:.2f} start={r.p_start:.2f} p60={r.p60:.2f} mins={r.emins:.0f}+-{r.sd_mins:.0f} "
                  f"GW{last+1}={r.xpts:.2f} (raw {r.xpts_raw:.2f}) {cfg['horizon']}GW={tot.xpts[x]:.1f} (raw {tot.xpts_raw[x]:.1f}){price} | {r.reason}" + (f" | P(ban triggered this GW)={r.p_ban_next:.2f}" if r.one_short else ""))
    for s0 in ["2026-27"]:   # price calibration, rolling origin by week
        preds = []
        for g in range(4, last):
            tr = pm[(pm.season < s0) | ((pm.season == s0) & (pm.snap < g))]
            preds.append(PriceModel().fit(tr).predict(pm[(pm.season == s0) & (pm.snap == g)]))
        q = pd.concat(preds).dropna(subset=["delta"])
        print("price rise", bt.brier(q.p_rise, q.delta > 0), "\nprice fall", bt.brier(q.p_fall, q.delta < 0))


if __name__ == "__main__":
    cfg = yaml.safe_load(open("config.yaml"))
    import os
    cfg["history_dir"] = os.environ.get("VORTEX_HISTORY", cfg["history_dir"])
    cfg["factors"]["ci_dir"] = os.environ.get("VORTEX_CI", cfg["factors"]["ci_dir"])
    if sys.argv[1] == "snapshot":
        from .data import FPLClient
        print(save_snapshot(FPLClient(cfg["cache_dir"], cfg["sleep_seconds"]).bootstrap()))
    elif sys.argv[1] == "ablation":
        ablation(cfg, incremental="--incremental" in sys.argv)
    else:
        predict(cfg, sys.argv[2:])
