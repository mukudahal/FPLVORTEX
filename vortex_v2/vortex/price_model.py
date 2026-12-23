"""Module 6: price changes. Logistic on momentum = net transfers / owners, and ownership.
Weekly horizon (only weekly history exists). sell = buy + floor((now-buy)/2) in 0.1m units.
value = v_M * E[sell(now+delta) - sell(now)], delta in {+1,0,-1} tenths."""
import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression


def sell_price(buy, now):
    """Integers in tenths of a million (FPL now_cost units)."""
    return now if now <= buy else buy + (now - buy) // 2


def price_value(p_rise, p_fall, buy, now, v_M=0.2):
    base = sell_price(buy, now)
    return v_M * (p_rise * (sell_price(buy, now + 1) - base) + p_fall * (sell_price(buy, now - 1) - base))


def table(snaps, total_managers=11_000_000):
    s = snaps.sort_values(["season", "element", "snap"]).copy()
    owners = (pd.to_numeric(s.selected_by_percent, errors="coerce") / 100 * total_managers).clip(lower=20000)
    s["momentum"] = (s.transfers_in_event - s.transfers_out_event) / owners
    s["own"] = np.log(owners)
    s["delta"] = s.groupby(["season", "element"]).now_cost.shift(-1) - s.now_cost
    return s.dropna(subset=["momentum", "own"])


class PriceModel:
    X = ["momentum", "own"]

    def fit(self, t):
        t = t.dropna(subset=["delta"])
        x = self._x(t)
        self.up = LogisticRegression(max_iter=1000).fit(x, t.delta > 0)
        self.down = LogisticRegression(max_iter=1000).fit(x, t.delta < 0)
        return self

    def _x(self, t):
        m = t.momentum.clip(-2, 2)
        return np.c_[m.clip(lower=0), (-m).clip(lower=0), t.own]

    def predict(self, t):
        x = self._x(t)
        return t.assign(p_rise=self.up.predict_proba(x)[:, 1], p_fall=self.down.predict_proba(x)[:, 1])
