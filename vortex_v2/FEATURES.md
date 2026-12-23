| Factor | Features | Source (as of before the deadline) | Result on 46 GWs | Used |
|---|---|---|---|---|
| Availability | chance, st_out, st_doubt, spells, absent, returning | weekly snapshot g-1, past minutes | RMSE -0.042, Brier(start) -0.0089 | yes |
| Suspension | banned, one_short | past cards | helps alone; tiny on top of availability | yes (also a hard rule) |
| Rotation | team_rot, depth, trend, dead | past line-ups | -0.0005 RMSE on top of availability: negligible | yes |
| Fatigue | W, W_rel, mins14, mins28 | all-competition minutes | no reliable gain on top of availability; MAE worse | no |
| Competitions | rest_days, n21, euro_before, euro_after, cup_3d | match schedule | no gain | no |
| Penalty / set-piece order | actual/expected takers 1.10 vs 0.94 (goals), 0.99 vs 0.95 (assists) | snapshot | not significance-tested | no |
| Price | momentum, ownership | weekly snapshots | rise Brier 0.0165 vs 0.0224; fall 0.068 vs 0.073 | reported, not in xPts |
