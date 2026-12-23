"""Leak-free features. Every value for (season, gw) uses only rows from EARLIER gameweeks.
Double gameweeks: both fixtures get the pre-gameweek value.

Decayed sum: S_t = x_{t-1} + d * S_{t-1}.
Shrinkage:   rate = (S_obs + k * prior) / (n + k)."""
import numpy as np
import pandas as pd


def _past(d, key, series, decay):
    """Decayed sum of strictly earlier gameweeks, per key."""
    g = series.fillna(0).groupby(key, sort=False)
    out = g.transform(lambda x: x.ewm(alpha=1 - decay, adjust=True).mean().shift(1)
                      * ((1 - decay ** np.arange(len(x))) / (1 - decay)))
    out = out.fillna(0).groupby([key, d.season, d.gw], sort=False).transform("first")
    todo = ~d.done
    if todo.any():   # freeze at today's value for every future gameweek
        out.loc[todo] = out[todo].groupby(key[todo], sort=False).transform("first")
    return out


def build(d):
    d = d.sort_values(["season", "gw", "kickoff_time", "fixture"]).reset_index(drop=True)
    played = d.minutes.notna()
    d["done"] = played
    start = (d.starts == 1).astype(float)
    key = d.name
    n = _past(d, key, played.astype(float), 0.8)
    # --- minutes features ---
    d["n"] = n
    d["start_rate"] = (_past(d, key, start, 0.8) + 0.5) / (n + 2)
    d["start_recent"] = (_past(d, key, start, 0.4) + 0.2) / (_past(d, key, played * 1.0, 0.4) + 1)
    d["mins_rate"] = _past(d, key, d.minutes / 90, 0.6) / _past(d, key, played * 1.0, 0.6).clip(lower=1)
    d["app_rate"] = (_past(d, key, (d.minutes > 0) * 1.0, 0.8) + 0.5) / (n + 2)
    d["sixty_rate"] = (_past(d, key, ((d.minutes >= 60) & (start == 1)) * 1.0, 0.9) + 1.7) / (
        _past(d, key, start, 0.9) + 2)
    d["price"] = d.value / 10

    # --- per-90 player rates, shrunk to the position mean of EARLIER seasons/GWs ---
    d["n90"] = _past(d, key, d.minutes / 90, 0.97)
    for col in ["xg", "xa", "bps", "bonus", "saves", "yellow_cards", "red_cards", "own_goals"]:
        prior = _position_prior(d, d[col], d.minutes / 90)
        d[col + "90"] = (_past(d, key, d[col], 0.97) + 8 * prior) / (d.n90 + 8)

    # --- defensive contribution hit rate per 60+ appearance ---
    thr = np.where(d.position == "DEF", 10, 12)
    long = (d.minutes >= 60) & (d.season >= "2025-26")
    hit = (long & (d.dc >= thr) & (d.position != "GK")).astype(float)
    prior = d.position.map({"GK": 0.0, "DEF": 0.25, "MID": 0.15, "FWD": 0.02})
    d["p_dc"] = (_past(d, key, hit, 0.97) + 5 * prior) / (_past(d, key, long * 1.0, 0.97) + 5)
    return d


def _position_prior(d, num, den):
    """Expanding position mean of num/den using strictly earlier gameweeks."""
    t = pd.DataFrame({"s": d.season, "g": d.gw, "p": d.position,
                      "a": num.fillna(0), "b": den.fillna(0)})
    agg = t.groupby(["p", "s", "g"])[["a", "b"]].sum()
    cum = agg.groupby(level="p").cumsum() - agg
    r = (cum.a / cum.b.where(cum.b > 0)).rename("r").reset_index()
    return t.merge(r, on=["p", "s", "g"], how="left").r.fillna(0).to_numpy()


def assemble(d, snaps, team_matches, minutes, cfg):
    """One row per player-fixture with every factor, using only pre-deadline information."""
    from .availability import add_availability
    from .competitions import add_competition_features
    from .fatigue import add_fatigue
    from .rotation import add_rotation
    from .suspensions import add_suspensions
    d = d[d.season >= "2025-26"].copy()
    d["ko"] = pd.to_datetime(d.kickoff_time, utc=True, format="mixed")
    before = pd.Timedelta(minutes=cfg["deadline_minutes_before_first_kickoff"])
    d["deadline"] = d.groupby(["season", "gw"]).ko.transform("min") - before
    last = d[d.minutes.notna()].groupby("season").gw.max()
    d["last_snap"] = d.season.map(last)
    d = add_availability(d, snaps)
    d = add_suspensions(d, cfg["yellow_rules"], cfg["red_ban_matches"])
    d = add_rotation(d, team_matches, cfg["manager_changes"])
    d = add_fatigue(d, minutes, cfg["workload_tau_days"])
    return add_competition_features(d, team_matches).reset_index(drop=True)
