"""Module 3: expected points per player-fixture.
m90 = E[mins]/90
share_g = xg90_player / (L * att_team)   => E[goals] = share_g * lambda_for * m90 = xg90*m90*lambda_for/(L*att)
E[goals] *= c_g (goals/xG), E[assists] *= c_a (FPL assists/xA), both fitted on training rows
P(CS points)  = P(60+) * exp(-lambda_against)
E[floor(N/2)] = mu/2 - (1-exp(-2mu))/4,  N~Poisson(mu)   (-1 per 2 conceded, GK/DEF)
E[floor(S/3)] = sum_{j>=1} P(S >= 3j)                     (GK saves)
appearance    = P(play) + P(60+)
defcon        = 2 * P(60+) * p_dc                         (2025-26 onwards)
bonus         = linear fit on the expected components (non-negative)."""
import numpy as np
from scipy.stats import poisson
from sklearn.linear_model import Ridge

GOAL = {"GK": 10, "DEF": 6, "MID": 5, "FWD": 4}
CS = {"GK": 4, "DEF": 4, "MID": 1, "FWD": 0}
BX = ["eg", "ea", "pcs_def", "bps90_m", "bonus90_m"]


class XPtsModel:
    def __init__(self, opp_adjust=True, use_bonus=True, use_dc=True):
        self.opp_adjust, self.use_bonus, self.use_dc = opp_adjust, use_bonus, use_dc
        self.cg, self.ca, self.bonus = 1.0, 1.0, None

    def _core(self, d):
        d = d.copy()
        pos = d.position
        m = d.emins / 90
        scale = (d.lam_for / (d.lg * d.att)) if self.opp_adjust else 1.0
        lam_a = d.lam_against if self.opp_adjust else d.lg
        d["eg"] = d.xg90 * m * scale * self.cg
        d["ea"] = d.xa90 * m * scale * self.ca
        d["p_cs"] = np.exp(-lam_a)
        d["pcs_def"] = d.p60 * d.p_cs * pos.isin(["GK", "DEF"])
        d["bps90_m"], d["bonus90_m"] = d.bps90 * m, d.bonus90 * m
        d["lam_a"] = lam_a
        return d

    def fit(self, train):
        """train needs minutes-model outputs. Fits c_g, c_a and the bonus regression."""
        t = train[train.minutes.notna()]
        self.cg = float(t.goals_scored.sum() / max(t.xg.sum(), 1))
        self.ca = float(t.assists.sum() / max(t.xa.sum(), 1))
        c = self._core(t)
        self.bonus = Ridge(alpha=1.0).fit(c[BX].to_numpy(), t.bonus.fillna(0))
        return self

    def predict(self, d):
        d = self._core(d)
        pos, m = d.position, d.emins / 90
        played60 = 85 / 90
        d["c_app"] = d.p_play + d.p60
        d["c_goal"] = d.eg * pos.map(GOAL)
        d["c_assist"] = 3 * d.ea
        d["c_cs"] = d.p60 * d.p_cs * pos.map(CS)
        mu = d.lam_a * played60
        d["c_gc"] = -d.p60 * (mu / 2 - (1 - np.exp(-2 * mu)) / 4) * pos.isin(["GK", "DEF"])
        s = d.saves90 * np.where(self.opp_adjust, d.lam_a / d.lg, 1.0)
        d["c_save"] = d.p_start * sum(poisson.sf(3 * j - 1, s) for j in range(1, 5)) * (pos == "GK")
        d["c_dc"] = 2 * d.p60 * d.p_dc * (d.season >= "2025-26") * self.use_dc
        d["c_card"] = -(d.yellow_cards90 + 3 * d.red_cards90 + 2 * d.own_goals90) * m
        b = np.clip(self.bonus.predict(d[BX].to_numpy()), 0, 3) if self.bonus is not None else 0
        d["c_bonus"] = b * (d.p_play > 0) * self.use_bonus
        d["xpts"] = d[[c for c in d.columns if c.startswith("c_")]].sum(axis=1)
        return d


def per_gameweek(pred, players=None, gws=None):
    """Sum double gameweeks; blank gameweeks become 0."""
    t = pred.pivot_table(index="name", columns="gw", values="xpts", aggfunc="sum")
    return t.reindex(index=players if players is not None else t.index,
                     columns=gws if gws is not None else t.columns).fillna(0.0)
