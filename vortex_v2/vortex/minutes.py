"""Module 2: minutes model. Three logistic regressions, logit P = b0 + b.x
  p_start = P(start)
  p_sub   = P(minutes>0 | not start)
  p60s    = P(minutes>=60 | start)
P(play) = p_start + (1-p_start)*p_sub
P(60+)  = p_start*p60s           (subs reaching 60 are ignored)
News flag a in [0,1] multiplies p_start and p_sub."""
import numpy as np
from sklearn.linear_model import LogisticRegression

X = ["start_rate", "start_recent", "mins_rate", "app_rate", "sixty_rate", "price", "n"]


class MinutesModel:
    def fit(self, train):
        t = train[train.minutes.notna()]
        st = t.starts == 1
        fit = lambda df, y: LogisticRegression(max_iter=500).fit(df[X].to_numpy(), y)
        self.start = fit(t, st)
        self.sub = fit(t[~st], t[~st].minutes > 0)
        self.p60 = fit(t[st], t[st].minutes >= 60)
        return self

    def predict(self, d, avail=None):
        x = d[X].to_numpy()
        a = np.ones(len(d)) if avail is None else np.asarray(avail, float)
        ps = self.start.predict_proba(x)[:, 1] * a
        sub = self.sub.predict_proba(x)[:, 1] * a
        q = self.p60.predict_proba(x)[:, 1]
        play = ps + np.maximum(a - ps, 0) / np.maximum(a, 1e-9) * sub
        p60 = ps * q
        emins = ps * (q * 85 + (1 - q) * 45) + (play - ps) * 20
        return d.assign(p_start=ps, p_play=play, p60=p60, emins=emins)
