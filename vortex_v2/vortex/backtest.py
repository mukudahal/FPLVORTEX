"""Rolling origin: to predict GW g, fit on rows strictly before (season, g)."""
import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from .minutes import MinutesModel
from .xpts import XPtsModel

VARIANTS = {"full": {}, "no_opponent": {"opp_adjust": False},
            "no_bonus": {"use_bonus": False}, "no_defcon": {"use_dc": False}}


def rolling(d, test_seasons, variants=("full",), refit_every=1):
    d = d.copy()
    # form baseline: mean points of the previous 5 gameweek rows
    d["form"] = d.groupby("name").total_points.transform(lambda x: x.shift(1).rolling(5, 1).mean())
    d["form"] = d.groupby(["name", "season", "gw"]).form.transform("first").fillna(0)
    out, fitted = [], None
    for s in test_seasons:
        for i, g in enumerate(sorted(d[d.season == s].gw.unique())):
            test = d[(d.season == s) & (d.gw == g)]
            if fitted is None or i % refit_every == 0:
                train = d[(d.season < s) | ((d.season == s) & (d.gw < g))]
                train = train[train.n > 0]
                mm = MinutesModel().fit(train)
                tp = mm.predict(train)
                fitted = mm, {v: XPtsModel(**VARIANTS[v]).fit(tp) for v in variants}
            mm, models = fitted
            t = mm.predict(test)
            base = None
            for v, model in models.items():
                p = model.predict(t)
                if base is None:
                    base = p
                base["pred_" + v] = p.xpts
            out.append(base)
    return pd.concat(out)


def metrics(p, col):
    """One row per player-GW."""
    g = p.groupby(["season", "gw", "element"]).agg(y=("total_points", "sum"), f=(col, "sum")
                                                   if col.startswith("pred") else (col, "first"))
    e = g.f - g.y
    rho = g.groupby(level=["season", "gw"]).apply(lambda x: spearmanr(x.f, x.y).statistic)
    return {"n": len(g), "rmse": np.sqrt((e ** 2).mean()), "mae": e.abs().mean(), "spearman": rho.mean()}


def brier(prob, outcome):
    base = outcome.mean()
    return {"brier": ((prob - outcome) ** 2).mean(), "base_rate_brier": base * (1 - base)}


def reliability(prob, outcome, bins=10):
    b = np.minimum((np.asarray(prob) * bins).astype(int), bins - 1)
    return pd.DataFrame({"bin": b, "pred": np.asarray(prob), "obs": np.asarray(outcome, float)}
                        ).groupby("bin").agg(n=("obs", "size"), pred=("pred", "mean"), obs=("obs", "mean"))
