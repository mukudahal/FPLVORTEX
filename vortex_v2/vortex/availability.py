"""Module 1: injuries/availability from dated weekly snapshots.
Snapshot n is taken after GW n, so GW g uses snapshot g-1 (never news from after the deadline).
P(avail | flag c) = (played + k*c) / (expected_play + k), k=30, fitted on training rows only."""
import json, gzip, time
from pathlib import Path
import numpy as np
import pandas as pd
from .competitions import SEASONS

COLS = ["id", "status", "chance_of_playing_next_round", "news", "news_added", "now_cost",
        "cost_change_event", "transfers_in_event", "transfers_out_event", "selected_by_percent",
        "penalties_order", "corners_and_indirect_freekicks_order"]
OUT = ["i", "s", "u", "n"]


def load_snapshots(root, seasons=("2025-26", "2026-27")):
    out = []
    for s in seasons:
        for f in (Path(root) / SEASONS[s] / "By Gameweek").glob("GW*/playerstats.csv"):
            d = pd.read_csv(f)
            if len(d):
                out.append(d.reindex(columns=COLS).assign(season=s, snap=int(f.parent.name[2:])))
    return pd.concat(out).rename(columns={"id": "element"}).drop_duplicates(["season", "snap", "element"])


def save_snapshot(bootstrap, folder="snapshots"):
    """Store a dated copy of the API state (run daily; feeds the price model and news history)."""
    Path(folder).mkdir(exist_ok=True)
    f = Path(folder) / (time.strftime("%Y-%m-%dT%H%MZ", time.gmtime()) + ".json.gz")
    with gzip.open(f, "wt") as h:
        json.dump(bootstrap["elements"], h)
    return f


def add_availability(d, snaps):
    s = snaps.sort_values(["season", "element", "snap"]).copy()
    flagged = s.status.fillna("a") != "a"
    prev = flagged.groupby([s.season, s.element]).shift(1, fill_value=False).astype(bool)
    s["spells"] = (flagged & ~prev).astype(int).groupby([s.season, s.element]).cumsum()
    d = d.assign(snap=np.minimum(d.gw - 1, d.last_snap))
    d = d.merge(s, on=["season", "element", "snap"], how="left")
    c = pd.to_numeric(d.chance_of_playing_next_round, errors="coerce")
    st = d.status.fillna("a")
    d["chance"] = (c / 100).fillna((st == "a").astype(float))
    late = pd.to_datetime(d.news_added, utc=True, errors="coerce", format="mixed") >= d.deadline
    d.loc[late, ["chance", "news"]] = [1.0, ""]          # leak guard
    d["st_out"], d["st_doubt"] = st.isin(OUT).astype(int), (st == "d").astype(int)
    d["spells"] = d.spells.fillna(0)
    return add_absence(d)


def add_absence(d):
    """absent = consecutive earlier GWs with no minutes; returning = back <=2 games after >=3 out."""
    g = d.groupby(["season", "element", "gw"], sort=True).minutes.sum(min_count=1).reset_index()
    rec = []
    for _, x in g.groupby(["season", "element"], sort=False):
        miss = since = last_gap = 0
        seen = False
        for m in x.minutes:
            rec.append((miss, int(seen and last_gap >= 3 and since < 2)))
            if pd.isna(m):
                continue                  # future: freeze
            if m > 0:
                if miss:
                    last_gap, since, seen = miss, 0, True
                else:
                    since += 1
                miss = 0
            else:
                miss += 1
    g[["absent", "returning"]] = rec
    g["absent"] = g.absent.clip(upper=10)
    return d.merge(g.drop(columns="minutes"), on=["season", "element", "gw"], how="left")


class ChanceCalibrator:
    K = 30

    def fit(self, t):
        play = (t.minutes > 0).astype(float)
        base = play[t.chance >= 1].groupby(t.element[t.chance >= 1]).mean()
        exp = t.element.map(base).fillna(play.mean())
        self.table = {}
        for c in [0.0, 0.25, 0.5, 0.75]:
            m = np.isclose(t.chance, c)
            self.table[c] = float((play[m].sum() + self.K * c) / (exp[m].sum() + self.K))
        self.table[1.0] = 1.0
        return self

    def predict(self, chance):
        x = sorted(self.table)
        return np.clip(np.interp(chance, x, [self.table[i] for i in x]), 0, 1)


def recovery_table(t, max_h, k=30):
    """P(play h GWs later | flag c now), relative to unflagged players. Returns {(h, c): multiplier}."""
    g = t.groupby(["season", "element", "gw"]).agg(chance=("chance", "first"), mins=("minutes", "sum")).reset_index()
    g["c"] = (g.chance * 4).round() / 4
    out = {}
    for h in range(max_h):
        later = g[["season", "element", "gw", "mins"]].assign(gw=g.gw - h)
        m = g.drop(columns="mins").merge(later, on=["season", "element", "gw"])
        play = (m.mins > 0).astype(float)
        base = play[m.c == 1].groupby(m.element[m.c == 1]).mean()
        exp = m.element.map(base).fillna(play.mean())
        for c in [0, .25, .5, .75, 1]:
            s = m.c == c
            out[h, c] = 1.0 if c == 1 else float(min((play[s].sum() + k * c) / (exp[s].sum() + k), 1))
    return out


def future_availability(fut, table, next_gw):
    """Fitted recovery by horizon. A dated suspension overrides it: out until the date, then available."""
    c = ((fut.chance * 4).round() / 4).to_numpy()
    a = np.array([table[int(g - next_gw), v] for g, v in zip(fut.gw, c)])
    text = fut.news.fillna("").str.extract(r"Suspended until (\d{1,2} \w{3})")[0]
    until = pd.to_datetime(text + " " + fut.ko.dt.year.astype(str), format="%d %b %Y", utc=True, errors="coerce")
    year = until.dt.year + (until < fut.deadline - pd.Timedelta(days=180)).astype(int)
    until = pd.to_datetime(dict(year=year.fillna(2000), month=until.dt.month.fillna(1),
                                day=until.dt.day.fillna(1)), utc=True).where(until.notna())
    dated = until.notna().to_numpy()
    a[dated] = (fut.ko[dated] > until[dated]).astype(float)
    return a
