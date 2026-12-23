import numpy as np
import pandas as pd
import pytest
from vortex.data import FPLClient, load_live, STATS
from vortex.features import build
from vortex.ratings import add_lambdas
from vortex.minutes import MinutesModel
from vortex.xpts import XPtsModel, per_gameweek


def synth(gws=12, seed=0):
    rng, rows = np.random.default_rng(seed), []
    for g in range(1, gws + 1):
        for h, team in [(True, "A"), (False, "B")]:
            for i, pos in enumerate(["GK", "DEF", "DEF", "MID", "MID", "FWD"]):
                s = int(rng.random() < (0.9 if i % 2 else 0.5))
                mins = int(rng.choice([90, 45], p=[.85, .15])) if s else int(rng.choice([0, 20]))
                r = dict(season="2025-26", gw=g, name=f"{team}{i}", element=i + 10 * h, position=pos,
                         team=team, fixture=g, was_home=h, kickoff_time=f"{g:03d}", value=50, xP=1.0)
                r.update({c: 0 for c in STATS})
                r.update(minutes=mins, starts=s, xg=rng.random() * .3, xa=rng.random() * .2,
                         goals_scored=int(rng.random() < .1), assists=int(rng.random() < .1),
                         total_points=int(rng.integers(0, 8)), bonus=int(rng.integers(0, 2)), bps=15)
                rows.append(r)
    return pd.DataFrame(rows)


def pipeline(d):
    d = add_lambdas(build(d))
    train = d[(d.gw < 9) & (d.n > 0)]
    mm = MinutesModel().fit(train)
    xm = XPtsModel().fit(mm.predict(train))
    return xm.predict(mm.predict(d[d.gw == 9])).sort_values("name")


def test_no_future_leakage():
    a = synth()
    b = a.copy()
    later = b.gw >= 9
    b.loc[later, ["xg", "xa", "minutes", "total_points", "bonus", "goals_scored"]] = 99
    b.loc[later, "starts"] = 0
    np.testing.assert_allclose(pipeline(a).xpts, pipeline(b).xpts)


def test_probabilities_and_components():
    p = pipeline(synth())
    assert ((p.p_start <= p.p_play + 1e-9) & (p.p_play <= 1) & (p.p60 <= p.p_start)).all()
    np.testing.assert_allclose(p.xpts, p.filter(like="c_").sum(axis=1))


def test_blank_and_double():
    p = pd.DataFrame({"name": ["x", "x"], "gw": [17, 17], "xpts": [2.0, 3.0]})
    t = per_gameweek(p, gws=[17, 18])
    assert t.loc["x", 17] == 5 and t.loc["x", 18] == 0


def test_floor_formula():
    mu = 1.4
    sim = np.random.default_rng(1).poisson(mu, 400000) // 2
    assert sim.mean() == pytest.approx(mu / 2 - (1 - np.exp(-2 * mu)) / 4, abs=0.005)


class Resp:
    def __init__(self, d): self.d = d
    def raise_for_status(self): pass
    def json(self): return self.d


class Fake:
    calls = 0

    def get(self, url, **kw):
        self.calls += 1
        if "bootstrap" in url:
            return Resp({"teams": [{"id": 1, "name": "A"}, {"id": 2, "name": "B"}],
                         "events": [{"id": 17, "is_next": True}],
                         "elements": [{"id": 5, "element_type": 4, "team": 1, "first_name": "F", "second_name": "L",
                                       "now_cost": 90, "status": "d", "chance_of_playing_next_round": 75,
                                       "ep_next": "4.0"}]})
        if "fixtures" in url:
            f = lambda i, e: {"id": i, "event": e, "team_h": 1, "team_a": 2, "kickoff_time": str(i)}
            return Resp([f(1, 16), f(2, 17), f(3, 17)])
        return Resp({"history": [{"fixture": 1, "round": 16, "was_home": True, "value": 90, "minutes": 90,
                                  "expected_goals": "0.5"}]})


def test_live_loader_and_cache(tmp_path):
    s = Fake()
    c = FPLClient(tmp_path, sleep=0, session=s)
    d, avail, nxt = load_live(c, "2026-27", horizon=2)
    assert nxt == 17 and avail["F L"] == 0.75
    assert len(d) == 3 and d.minutes.isna().sum() == 2 and d.xg.iloc[0] == 0.5
    n = s.calls
    load_live(c, "2026-27", horizon=2)
    assert s.calls == n


def test_future_gameweeks_are_frozen():
    d = synth()
    d.loc[d.gw >= 9, STATS] = np.nan
    f = add_lambdas(build(d))
    f = f[f.gw >= 9]
    for col in ["start_rate", "mins_rate", "xg90", "att"]:
        assert f.groupby("name")[col].nunique().max() == 1, col
