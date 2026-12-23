import numpy as np
import pandas as pd
from vortex.availability import add_absence
from vortex.competitions import add_competition_features
from vortex.fatigue import add_fatigue
from vortex.minutes_model import sample_minutes
from vortex.price_model import sell_price, price_value
from vortex.suspensions import add_suspensions, p_ban_next
from vortex.xpts import per_gameweek

T = lambda s: pd.Timestamp(s, tz="UTC")


def cards(yellows, reds=None, future=1):
    n = len(yellows) + future
    return pd.DataFrame({"season": "2026-27", "element": 1, "gw": range(1, n + 1), "fixture": range(n),
                         "yellow_cards": yellows + [np.nan] * future,
                         "red_cards": (reds or [0] * len(yellows)) + [np.nan] * future,
                         "minutes": [90] * len(yellows) + [np.nan] * future})


def test_fifth_yellow_bans_one_match():
    d = add_suspensions(cards([1, 1, 1, 1, 1], future=2))
    assert d.one_short.tolist()[4] == 1 and d.banned.tolist() == [0] * 5 + [1, 0]


def test_no_ban_after_cutoff():
    d = add_suspensions(cards([0] * 16 + [1, 1, 1, 1, 1]))  # fifth card in club match 21
    assert d.banned.iloc[-1] == 0


def test_red_card_and_card_risk():
    assert add_suspensions(cards([0, 0], reds=[0, 1])).banned.iloc[-1] == 1
    assert p_ban_next(np.array([0]), [0.5], [90])[0] == 0
    assert 0.3 < p_ban_next(np.array([1]), [0.5], [90])[0] < 0.5


def test_loan_return_new_signing_and_return_flag():
    mins = [90, 0, 0, 0, 90, np.nan]
    d = pd.DataFrame({"season": "s", "element": 1, "gw": range(1, 7), "minutes": mins})
    d = pd.concat([d, pd.DataFrame({"season": "s", "element": 2, "gw": [6], "minutes": [np.nan]})])
    r = add_absence(d)
    assert r[r.element == 1].absent.tolist() == [0, 0, 1, 2, 3, 0]
    assert r[r.element == 1].returning.iloc[-1] == 1
    assert r[r.element == 2].absent.iloc[0] == 0


def test_workload_uses_only_pre_deadline_matches():
    d = pd.DataFrame({"season": "s", "element": [1], "gw": [2], "deadline": [T("2026-01-10")]})
    m = pd.DataFrame({"season": "s", "element": 1, "ko": [T("2026-01-02"), T("2026-01-11")], "mins": [90, 90]})
    r = add_fatigue(d, m, tau=8)
    assert np.isclose(r.W[0], 90 / np.e) and r.mins14[0] == 90


def test_european_flags():
    d = pd.DataFrame({"season": "s", "team": ["A"], "ko": [T("2026-01-10 15:00")], "deadline": [T("2026-01-10 11:00")]})
    m = pd.DataFrame({"season": "s", "team": "A", "ko": [T("2026-01-07 20:00"), T("2026-01-13 20:00")],
                      "tournament": "Champions League"})
    r = add_competition_features(d, m).iloc[0]
    assert r.euro_before == 1 and r.euro_after == 1 and r.n21 == 1 and 2.7 < r.rest_days < 2.9


def test_sell_price_and_value():
    assert sell_price(100, 101) == 100 and sell_price(100, 102) == 101 and sell_price(100, 98) == 98
    assert price_value(1, 0, 100, 100) == 0 and price_value(0, 1, 100, 100, v_M=1) == -1


def test_sampling_respects_availability():
    p = pd.DataFrame({"p_avail": [0.0, 0.5], "p_start": [0.0, 0.4], "p_play": [0.0, 0.45],
                      "m_start": [85, 85], "m_sub": [20, 20]})
    s = sample_minutes(p, 100000)
    assert s[0].sum() == 0 and abs((s[1] > 0).mean() - 0.45) < 0.01


def test_blank_and_double_gameweek():
    p = pd.DataFrame({"name": "x", "gw": [2, 2], "xpts": [1.0, 2.0]})
    assert per_gameweek(p, gws=[1, 2]).loc["x"].tolist() == [0, 3]


def test_dated_suspension_and_future_ban():
    from vortex.availability import future_availability
    from vortex.suspensions import future_ban_prob
    f = pd.DataFrame({"chance": [0.0, 0.0], "gw": [17, 18], "news": ["Suspended until 29 Dec"] * 2,
                      "ko": [T("2026-12-26"), T("2026-12-30")], "deadline": [T("2026-12-26"), T("2026-12-30")]})
    assert future_availability(f, {(0, 0.0): 0.0, (1, 0.0): 0.1}, 17).tolist() == [0, 1]
    assert np.allclose(future_ban_prob([1, 1, 1], [.2, .2, .2], [0, 1, 2], [17, 18, 19]), [0, .2, .16])
