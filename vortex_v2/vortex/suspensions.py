"""Module 2: PL yellow accumulation (5 by club match 19: 1 game; 10 by 32: 2; 15: 3) and red cards.
P(ban next) = P(card this match) if one yellow short, P(card) = 1-exp(-yc90*E[mins]/90*ref).
Straight-red ban length beyond red_ban_matches comes from the FPL 's' status."""
import numpy as np
import pandas as pd

RULES = [[5, 19, 1], [10, 32, 2], [15, 38, 3]]


def add_suspensions(d, rules=RULES, red_ban=1):
    g = d.groupby(["season", "element", "gw"], sort=True).agg(
        y=("yellow_cards", "sum"), r=("red_cards", "sum"), n=("fixture", "count"),
        done=("minutes", "count")).reset_index()
    rec = []
    for _, x in g.groupby(["season", "element"], sort=False):
        cards = games = left = 0
        for y, r, n, done in zip(x.y, x.r, x.n, x.done):
            short = any(cards == c - 1 and games < by for c, by, _ in rules)
            rec.append((int(left > 0), int(short), cards))
            if not done:
                left = max(left - n, 0)
                continue
            left = max(left - n, 0)
            for _ in range(n):
                games += 1
            new = cards + int(y)
            for c, by, ban in rules:
                if cards < c <= new and games <= by:
                    left = max(left, ban)
            if r > 0:
                left = max(left, red_ban)
            cards = new
    g[["banned", "one_short", "yellows"]] = rec
    return d.merge(g[["season", "element", "gw", "banned", "one_short", "yellows"]],
                   on=["season", "element", "gw"], how="left")


def p_ban_next(one_short, yc90, emins, ref=1.0):
    return np.where(one_short == 1, 1 - np.exp(-np.asarray(yc90) * np.asarray(emins) / 90 * ref), 0.0)


def future_ban_prob(one_short, p_card, horizon_index, club_match, cutoff=19):
    """P(serving a yellow ban h GWs after the next): the deciding card came h-1 GWs after it.
    = q*(1-q)^(h-1), only if that card arrives by the cut-off match."""
    h, q = np.asarray(horizon_index), np.asarray(p_card)
    ok = (np.asarray(one_short) == 1) & (h >= 1) & (np.asarray(club_match) - 1 <= cutoff)
    return np.where(ok, q * (1 - q) ** np.maximum(h - 1, 0), 0.0)
