"""Minutes with factors. Classifiers P(start), P(sub on), P(60+|start); ridge E[mins|start], E[mins|sub].
kind='logit' or 'gbm' (+ isotonic fitted on the latest 6 training GWs).
E[M] = ps*ms + pb*mb;  Var = ps*(vs+ms^2) + pb*(vb+mb^2) - E[M]^2,  pb = (1-ps)*P(sub)."""
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression, Ridge
from .availability import ChanceCalibrator
from .minutes import X as BASE

GROUPS = {
    "availability": ["chance", "st_out", "st_doubt", "spells", "absent", "returning"],
    "suspension": ["banned", "one_short"],
    "rotation": ["team_rot", "depth", "trend", "dead"],
    "fatigue": ["W", "W_rel", "mins14", "mins28"],
    "competitions": ["rest_days", "n21", "euro_before", "euro_after", "cup_3d"],
}


class _Clf:
    def __init__(self, kind, x, y, order):
        self.iso = None
        if kind == "logit":
            self.m = LogisticRegression(max_iter=2000, C=0.5)
            self.mu, self.sd = x.mean(0), x.std(0) + 1e-9
            self.m.fit((x - self.mu) / self.sd, y)
            return
        self.mu, self.sd = 0, 1
        cut = np.sort(np.unique(order))[-6]
        tr = order < cut
        self.m = HistGradientBoostingClassifier(max_depth=3, max_iter=150, learning_rate=0.05,
                                                early_stopping=False).fit(x[tr], y[tr])
        self.iso = IsotonicRegression(out_of_bounds="clip", y_min=0.001, y_max=0.999).fit(
            self.m.predict_proba(x[~tr])[:, 1], y[~tr])

    def __call__(self, x):
        p = self.m.predict_proba((x - self.mu) / self.sd)[:, 1]
        return self.iso.predict(p) if self.iso is not None else p


class FactorMinutes:
    def __init__(self, groups=(), kind="logit"):
        self.cols = BASE + [c for g in groups for c in GROUPS[g]]
        self.kind, self.avail = kind, "availability" in groups

    def fit(self, t):
        t = t[t.minutes.notna()]
        x = t[self.cols].fillna(0).to_numpy(float)
        st = (t.starts == 1).to_numpy()
        order = (t.season.str[:4].astype(int) * 100 + t.gw).to_numpy()
        m = t.minutes.to_numpy(float)
        on = ~st & (m > 0)
        self.start = _Clf(self.kind, x, st, order)
        self.sub = _Clf(self.kind, x[~st], m[~st] > 0, order[~st])
        self.q = _Clf(self.kind, x[st], m[st] >= 60, order[st])
        self.ms, self.mb = Ridge(10.0).fit(x[st], m[st]), Ridge(10.0).fit(x[on], m[on])
        self.vs = float(np.var(m[st] - self.ms.predict(x[st])))
        self.vb = float(np.var(m[on] - self.mb.predict(x[on])))
        self.cal = ChanceCalibrator().fit(t) if self.avail else None
        return self

    def predict(self, d, p_avail=None):
        x = d[self.cols].fillna(0).to_numpy(float)
        if p_avail is None:
            p_avail = self.cal.predict(d.chance.to_numpy()) if self.cal else np.ones(len(d))
        a = np.asarray(p_avail, float)
        ps = np.minimum(self.start(x), a)
        pb = np.minimum((1 - ps) * self.sub(x), np.maximum(a - ps, 0))
        ms, mb = np.clip(self.ms.predict(x), 30, 90), np.clip(self.mb.predict(x), 1, 45)
        em = ps * ms + pb * mb
        var = ps * (self.vs + ms ** 2) + pb * (self.vb + mb ** 2) - em ** 2
        return d.assign(p_avail=a, p_start=ps, p_play=ps + pb, p60=ps * self.q(x), emins=em,
                        sd_mins=np.sqrt(np.maximum(var, 0)), m_start=ms, m_sub=mb,
                        uncertain=(d.get("st_doubt", 0) == 1) | (np.sqrt(np.maximum(var, 0)) > 35))


def sample_minutes(p, n=20000, seed=0):
    """(rows, n) minutes. Availability is one Bernoulli per simulation, then start, then sub."""
    rng = np.random.default_rng(seed)
    a, ps = p.p_avail.to_numpy()[:, None], p.p_start.to_numpy()[:, None]
    pb = (p.p_play - p.p_start).to_numpy()[:, None]
    avail = rng.random((len(p), n)) < a
    u = rng.random((len(p), n))
    safe = np.maximum(a, 1e-12)
    start = avail & (u < ps / safe)
    sub = avail & ~start & (u < (ps + pb) / safe)
    return start * p.m_start.to_numpy()[:, None] + sub * p.m_sub.to_numpy()[:, None]
