# VORTEX v2, step 1: data, minutes, xPts

    pip install -r requirements.txt
    git clone https://github.com/vaastav/Fantasy-Premier-League
    # set history_dir in config.yaml to Fantasy-Premier-League/data
    python -m pytest -q
    python -m vortex.cli backtest
    python -m vortex.cli predict --players Haaland Fernandes Jacquet Muharemovic Cuyper

Math is in each module's docstring. Results: backtest_report.txt.

Assumptions and weaknesses
- `predict` has only been tested against a mocked FPL API.
- fpl_xP in the backtest is not a fair baseline: its capture time is unverified and it looks post-deadline.
- Historical news flags are not available, so the backtest runs without them.
- News fades by half each gameweek; no suspension or return-date logic.
- Poisson goals, independent home/away; no Dixon-Coles yet. Home multiplier fixed at 1.10/0.90.
- Players are matched across seasons by full name.
- Better data: timestamped pre-deadline ep_next and news (data/forecast-archive), bookmaker odds, lineups.

## Step 2: availability, cards, rotation, fatigue, competitions, price

    git clone https://github.com/olbauday/FPL-Core-Insights   # set factors.ci_dir
    python -m vortex.run ablation
    python -m vortex.run ablation --incremental
    python -m vortex.run predict Haaland Jacquet
    python -m vortex.run snapshot                             # run daily

See FEATURES.md for what passed. Limits: news snapshots are weekly; "manager effect" is empirical-Bayes
club shrinkage, not a full hierarchical model; manager changes are configurable but untested; no referee,
travel, age or weather data; price horizon is one week; the Monte Carlo itself is not built yet
(sample_minutes is its input).
