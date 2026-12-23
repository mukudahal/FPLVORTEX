"""Module 3: rotation. Club random effect by empirical Bayes:
r_team = (S_changes + k*league_mean)/(n + k), changes = new starters vs previous XI / 11,
decayed, k=8. depth = same-position teammates who start often. dead = GW>=35 and mid-table."""
import pandas as pd


def add_rotation(d, team_matches, manager_changes=(), k=8.0):
    d = d.copy()
    xi = d[(d.starts == 1)].groupby(["season", "team", "gw"]).element.apply(set)
    state, rows = {}, []
    league = 0.2
    for (s, team, gw), cur in xi.sort_index(level=[0, 2]).items():
        prev, S, n = state.get((s, team), (None, 0.0, 0.0))
        if any(c["team"] == team and c["gw"] == gw for c in manager_changes):
            prev, S, n = None, 0.0, 0.0
        rows.append((s, team, gw, (S + k * league) / (n + k)))
        if prev is not None:
            ch = min(len(cur - prev) / 11, 1.0)
            S, n = 0.9 * S + ch, 0.9 * n + 1
        state[(s, team)] = (cur, S, n)
    r = pd.DataFrame(rows, columns=["season", "team", "gw", "team_rot"])
    d = d.merge(r, on=["season", "team", "gw"], how="left")
    last = d.dropna(subset=["team_rot"]).sort_values("gw").groupby(["season", "team"]).team_rot.last()
    d["team_rot"] = d.team_rot.fillna(pd.Series([last.get(k_, league) for k_ in zip(d.season, d.team)], index=d.index))
    reg = (d.start_rate > 0.3).astype(int)
    d["depth"] = reg.groupby([d.season, d.gw, d.fixture, d.team, d.position]).transform("sum") - reg
    d["trend"] = d.start_recent - d.start_rate

    pl = team_matches[(team_matches.tournament == "Premier League") & team_matches.gf.notna()].copy()
    pl["pts"] = (pl.gf > pl.ga) * 3 + (pl.gf == pl.ga) * 1
    d["dead"] = 0
    for s, gw in d[d.gw >= 35][["season", "gw"]].drop_duplicates().itertuples(index=False):
        table = pl[(pl.season == s) & (pl.gw < gw)].groupby("team").pts.sum().rank(ascending=False)
        mid = table[(table >= 8) & (table <= 15)].index
        d.loc[(d.season == s) & (d.gw == gw) & d.team.isin(mid), "dead"] = 1
    return d
