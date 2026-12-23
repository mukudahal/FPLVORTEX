"""Module 4: workload  W = sum_i minutes_i * exp(-days_ago_i / tau)  over matches before the deadline.
W_rel = W - player's own mean W at earlier deadlines.  (Travel and age: no data, not modelled.)"""
import numpy as np
import pandas as pd


def add_fatigue(d, minutes, tau=8.0):
    hist = {k: (g.ko.dt.tz_convert(None).to_numpy(), g.mins.fillna(0).to_numpy(float))
            for k, g in minutes.groupby(["season", "element"])}
    keys = d[["season", "element", "gw", "deadline"]].drop_duplicates(["season", "element", "gw"])
    out = []
    for s, e, gw, dl in keys.itertuples(index=False):
        t, m = hist.get((s, e), (np.array([], "datetime64[ns]"), np.array([])))
        ago = (np.datetime64(dl.tz_convert(None)) - t) / np.timedelta64(1, "D")
        ok = ago > 0
        out.append((s, e, gw, float((m[ok] * np.exp(-ago[ok] / tau)).sum()),
                    float(m[ok & (ago <= 14)].sum()), float(m[ok & (ago <= 28)].sum())))
    w = pd.DataFrame(out, columns=["season", "element", "gw", "W", "mins14", "mins28"]).sort_values(["season", "gw"])
    typical = w.groupby(["season", "element"]).W.transform(lambda x: x.expanding().mean().shift(1))
    w["W_rel"] = w.W - typical.fillna(w.W)
    return d.merge(w, on=["season", "element", "gw"], how="left")
