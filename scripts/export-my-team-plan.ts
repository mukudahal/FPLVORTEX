import { renderMyTeamSocialCaption } from './my-team-social-caption';
import { buildPlayerConsiderations, fetchVerifiedPlayerConsiderations } from './player-considerations';
import { applyCompletedFreeTransfers, type CompletedMoves } from './personal-completed-transfers';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { enrichPlayers, toRepoElement } from '../src/lib/analytics';
import { toRepoFixtures, toRepoTeams } from '../src/lib/fixtures';
import { runPlannerSimulation } from '../src/lib/repoModel/compassPlanner';
import { estimateMinutesDistribution } from '../src/lib/repoModel/minutes';
import { v2MinutesDistribution,V2_MINUTES_MODEL,factorFeatures,type V2MinutesHistory } from '../src/lib/repoModel/v2Minutes';
import { loadV2MinutesHistory } from './v2-planner-history';
import { makeFixtureForecasts } from '../src/lib/fixtureForecast';
import { mapOfficialChipToPlanningChip } from '../src/lib/freeTransfers';
import { getSnapshotFreshness } from '../src/lib/snapshotFreshness';
import { RULES_2026_27, validateSeasonChipPlan } from '../src/lib/repoModel/seasonRules';
import { managerFixtureRisk, personalFixtureOpportunities } from './personal-fixture-context';
import { parsePersonalContext } from './personal-plan-context';
import { personalGoalkeeperPolicy } from './personal-goalkeeper-policy';
import { checkPersonalReferences } from './personal-reference-check';
import { readRankGoal, type RankGoalObservation } from './personal-rank-goal';
import { verifyPublicEntry } from './verify-personal-state';
import { auditPlanSources } from './plan-source-audit';
import { fetchOfficialSnapshot } from '../server/officialSnapshot';
import { getEntry } from '../server/fpl';
import { PERSONAL_V2 } from '../src/lib/repoModel/decisionPolicy';
import { currentPersonalEvidence } from './backtest-personal-decisions';
import { writeDecisionLog } from './personal-decision-log';
import { productionModelVersion, writeImmutableArchive } from '../server/forecastArchive';
import type { EntryData, LeagueData, Snapshot } from '../src/lib/types';

const money = (n: number) => (n / 10).toFixed(1);
const round = (n: number) => Math.round(n * 100) / 100;
const chipNames = { wc: 'Wildcard', fh: 'Free Hit', bb: 'Bench Boost', tc: 'Triple Captain' } as const;

async function get<T>(url: string, timeoutMs = 120_000): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error('Data retrieval failed: HTTP ' + res.status + ' at ' + new URL(url).pathname);
  return await res.json() as T;
}

function assertPlanningSnapshot(snapshot: Snapshot, asOf: Date) {
  if (getSnapshotFreshness(snapshot.meta, asOf).status !== 'recent' ||
      !snapshot.meta.upstreamOk || !['live', 'cache'].includes(snapshot.meta.source)) {
    throw new Error('Fresh official-backed snapshot required; refusing stale or offline projections.');
  }
  if (snapshot.meta.season !== RULES_2026_27.season) {
    throw new Error('No verified scoring and chip rules for snapshot season ' + snapshot.meta.season);
  }
}

export async function loadPlanningSnapshot(base: string, official = fetchOfficialSnapshot): Promise<{ snapshot: Snapshot; sourceUrl: string }> {
  const sourceUrl = base + '/api/vortex/snapshot?refresh=1';
  try {
    const snapshot = await get<Snapshot>(sourceUrl,20_000);
    assertPlanningSnapshot(snapshot, new Date());
    return { snapshot, sourceUrl };
  } catch (error) {
    console.error('VORTEX snapshot unavailable or unusable. Attempting direct official FPL retrieval.');
    try {
      const snapshot = await official();
      assertPlanningSnapshot(snapshot, new Date());
      return { snapshot, sourceUrl: (process.env.FPL_API_BASE ?? 'https://fantasy.premierleague.com/api') };
    } catch (officialError) {
      throw new AggregateError([error, officialError], 'Neither snapshot source supplied fresh verified FPL inputs.', { cause: officialError });
    }
  }
}

function validateChipHistory(history: unknown, next: number) {
  if (history === undefined) return;
  if (!Array.isArray(history)) throw new Error('Invalid chip inventory.');
  const uses = history.map(row => {
    const chip = mapOfficialChipToPlanningChip(row?.name);
    if (!chip || !Number.isInteger(row.event)) throw new Error('Unrecognised chip history.');
    if (row.event >= next) throw new Error('Chip history contains a future commitment.');
    return { gw: row.event as number, chip };
  });
  const errors = validateSeasonChipPlan(uses);
  if (errors.length) throw new Error('Invalid chip history. ' + errors.join(' '));
}

export function buildFiveWeekPlan(snapshot: Snapshot, entry: EntryData, asOf = new Date(), confirmedState?: { squad: number[]; bankTenths: number; freeTransfers: number; sellingPrices: Record<number, number>; chipsUsed?: EntryData['chipsUsed'] }, evidence?: unknown, completed?: CompletedMoves, v2History?: V2MinutesHistory) {
  const now = asOf.getTime();
  assertPlanningSnapshot(snapshot, asOf);
  if (entry.provenance?.kind !== 'official' || !entry.provenance.requestedIdVerified || !['live','cache'].includes(entry.source)) throw new Error('Verified official entry required; no archived or demo team.');
  const next = [...snapshot.gameweeks].filter(g => Date.parse(g.deadlineTime) > now && !g.finished).sort((a,b) => Date.parse(a.deadlineTime) - Date.parse(b.deadlineTime))[0]?.id;
  if (!next || next !== snapshot.meta.nextEventId) throw new Error('No consistent unpassed deadline. Refresh official data.');
  if (entry.currentEvent !== snapshot.meta.currentEventId || entry.history.event !== entry.currentEvent) {
    throw new Error('Official picks and snapshot refer to different gameweeks.');
  }
  const rawEntryTime = Date.parse(entry.provenance.sourceCapturedAt ?? entry.generatedAt);
  if (!Number.isFinite(rawEntryTime) || rawEntryTime > now || now - rawEntryTime > 30 * 60_000) {
    throw new Error('Verified entry is stale or has an invalid generation time.');
  }
  if (confirmedState && completed !== undefined) throw new Error('Supply a confirmed squad or completed transfers, to avoid applying moves twice.');
  const completedState = completed !== undefined ? applyCompletedFreeTransfers(snapshot,entry,completed) : undefined;
  confirmedState ??= completedState;
  if (!confirmedState && mapOfficialChipToPlanningChip(entry.activeChip) === 'fh') {
    throw new Error('Last public picks are a temporary Free Hit squad. Supply the restored manager-confirmed state.');
  }
  const ids = confirmedState?.squad ?? entry.picks.map(p => p.element);
  const bank = confirmedState?.bankTenths ?? entry.history.bank;
  const ft = confirmedState?.freeTransfers ?? entry.freeTransfers;
  const sellingPrices = confirmedState?.sellingPrices ?? Object.fromEntries(entry.picks.map(p => [p.element, p.sellingPrice == null ? NaN : Math.round(p.sellingPrice * 10)]));
  if (ids.length !== 15 || new Set(ids).size !== 15 || ids.some(id => !Number.isInteger(sellingPrices[id]) || sellingPrices[id] <= 0)) throw new Error('15 unique players and effective selling prices required.');
  if (!confirmedState && (entry.recentTransfers ?? []).some(t => t.event >= next)) throw new Error('Published upcoming transfers detected; provide confirmed current state to avoid stale bank or double counting.');
  const players = enrichPlayers(snapshot, 'balanced');
  const byId = new Map(players.map(p => [p.id,p]));
  if (ids.some(id => !byId.has(id))) throw new Error('Squad player missing from snapshot.');
  if (ids.some(id => sellingPrices[id] > byId.get(id)!.cost)) throw new Error('Effective selling price exceeds current market price.');
  validateChipHistory(confirmedState ? confirmedState.chipsUsed : entry.chipsUsed, next);
  const teams = new Map(snapshot.teams.map(t => [t.id,t]));
  const fixtures = toRepoFixtures(snapshot.fixtures);
  const elements = snapshot.players.map(toRepoElement);
  const elem = new Map(elements.map(p => [p.id,p]));
  const chipsUsed = confirmedState ? confirmedState.chipsUsed : entry.chipsUsed;
  const completedEvents = snapshot.gameweeks.filter(g => g.finished).length;
  const halfStart = next <= RULES_2026_27.chipHalfBoundary ? 1 : RULES_2026_27.chipHalfBoundary+1;
  const spentThisHalf = new Set(chipsUsed?.filter(c=>c.event>=halfStart && c.event<next).map(c=>mapOfficialChipToPlanningChip(c.name)));
  const horizonOnly = chipsUsed===undefined || RULES_2026_27.chips.every(c=>spentThisHalf.has(c));
  const completedGw = Math.max(0, ...snapshot.gameweeks.filter(g=>g.finished && g.dataChecked).map(g=>g.id));
  const context = parsePersonalContext(evidence, snapshot.meta.season, completedGw, next, asOf, new Set(byId.keys()));
  const newsByPlayer = new Map(context.teamNews.map(item=>[item.playerId,item]));
  const reportAvailability = (id: number, gw: number) => {
    const news = newsByPlayer.get(id);
    const p = byId.get(id)!;
    return news && gw<=news.throughGw ? news : {status:p.status,chance:p.chance};
  };
  const cohortPlayers = new Map(context.cohort?.players.map(p=>[p.id,p]));
  const goalkeeperPolicy = personalGoalkeeperPolicy(
    snapshot, players.map(p=>({...p,...reportAvailability(p.id,next)})), ids,
    new Set(context.teamNews.filter(n=>n.chance===0 && n.throughGw>next).map(n=>n.playerId)),
  );
  const result = runPlannerSimulation({
    players, v2MinutesHistory:v2History, captaincyViceFallback:true, goalkeeperTransfers:goalkeeperPolicy.transfers, localForecastsOnly:true, fullHorizonTransferShortlist:true, maxNormalMoves:3, horizonOnly, automaticChipThroughGw:next<=19?19:38, currentSquadIds:ids, bankTenths:bank, freeTransfersNow:ft, sellingPrices,
    nextGw:next, horizon:context.horizon, decay:.9, draws:10000, personalV2:PERSONAL_V2, availabilityOverrides:context.teamNews,
    chipsUsed: chipsUsed?.map(use => ({ name: mapOfficialChipToPlanningChip(use.name)!, event: use.event })), chipHistoryKnown:chipsUsed !== undefined,
    repoFixtures:fixtures, repoTeams:toRepoTeams(snapshot.teams), repoElements:elements,
    completedEvents,
    importedProjectionFileDate:snapshot.meta.repoData?.projectionFileDate ?? null,
    forecastAsOf:asOf.toISOString(), startedEvent:entry.startedEvent,
  });
  const weeks = result.strategy.weeks.filter(w => result.gws.includes(w.gw));
  if (weeks.length !== Math.min(context.horizon,RULES_2026_27.gameweeks+1-next) || weeks.some((w,i) => w.gw !== next+i)) throw new Error('Planner did not produce the complete rolling horizon.');
  let lastDeadline = now;
  for (const gw of result.gws) {
    const events = snapshot.gameweeks.filter(g => g.id === gw);
    const deadline = Date.parse(events[0]?.deadlineTime ?? '');
    if (events.length !== 1 || events[0].finished || !Number.isFinite(deadline) || deadline <= lastDeadline) {
      throw new Error('Incomplete or inconsistent forecast deadline in GW' + gw);
    }
    lastDeadline = deadline;
  }
  const teamForecasts = makeFixtureForecasts(snapshot, 'vortex', result.gws);
  const matchForecasts = [...teamForecasts.values()].flat();
  const fixtureOpportunities = result.gws.map(gw => personalFixtureOpportunities(matchForecasts, gw));
  const name = (id: number) => byId.get(id)!.name;
  const describe = (id: number, gw: number) => {
    const p = byId.get(id)!;
    const matches = snapshot.fixtures.filter(f => f.event === gw && (f.teamH === p.teamId || f.teamA === p.teamId));
    const availability = reportAvailability(id,gw);
    const adjusted = {...elem.get(id)!,status:availability.status,chance_of_playing_next_round:availability.chance};
    const m = v2History ? v2MinutesDistribution(adjusted,v2History.get(id),next,Math.max(1,completedEvents),gw-next)
      : estimateMinutesDistribution(adjusted,Math.max(1,completedEvents),gw-next);
    return { id, name:p.name, code:p.code, teamCode:teams.get(p.teamId)?.code ?? null, club:teams.get(p.teamId)?.shortName, position:p.position,
      priceTenths:p.cost, xG:p.xG, xA:p.xA, ownership:p.ownership, threat:p.threat, defensiveContributions:p.defensiveContribution,
      penaltyOrder:p.penaltiesOrder, newsAdded:p.newsAdded ?? null, perFixtureStartProbability: m.pStart, perFixture60Probability: m.p60,
      teamCleanSheetByFixture:(teamForecasts.get(p.teamId+':'+gw) ?? []).map(f => ({fixtureId:f.fixture.id,probability:f.cleanSheet})), xPts:result.forecastByGw[gw][id],
      localExpectedMinutes:round(m.expectedMinutes * matches.length), form:p.form,
      status:availability.status, chance:availability.chance, news:p.news, netTransfers:p.transfersInEvent-p.transfersOutEvent,
      observedPriceChangeTenths:p.costChangeEvent ?? null, xGI:p.xGI,
      fixtures:matches.map(f => {
        const home = f.teamH === p.teamId;
        const opponent = teams.get(home ? f.teamA : f.teamH);
        return { opponent:opponent?.shortName, home, fdr:home?f.teamHDifficulty:f.teamADifficulty,
          managerRisk:managerFixtureRisk(opponent?.code) };
      }),
    };
  };
  let permanent = [...ids], permanentBank = bank;
  const rows = weeks.map(w => {
    const before = [...permanent], beforeBank = permanentBank;
    const {rollThisWeek:hold, fixedHold:fixed, sameSquadNoChip:noChip} = result.lineupBaselinesByGw[w.gw];
    const fixedHoldLineup = { starters:fixed.starters, bench:fixed.bench, captainId:fixed.captainId, viceId:fixed.viceId };
    const candidates = (result.monteCarlo.captainsByGw?.[w.gw] ?? []).map(r => ({
      ...r, name:name(r.id), ownership:byId.get(r.id)!.ownership, xPts:result.forecastByGw[w.gw][r.id],
      cohortOwnership:cohortPlayers.get(r.id)?.ownership ?? null,
      cohortEO:cohortPlayers.get(r.id)?.effectiveOwnership ?? null,
    }));
    const risk = (c: typeof candidates[number]) => c.withVice ?? c;
    const safest = [...candidates].sort((a,b)=>risk(a).pBlank-risk(b).pBlank ||
      risk(b).p10-risk(a).p10 || risk(b).mean-risk(a).mean)[0];
    // Among players less owned than the preferred captain, rank by paired haul frequency.
    const differential = candidates.filter(c=>c.id!==w.lineup.captainId &&
      describe(c.id,w.gw).perFixtureStartProbability>=.75 &&
      (context.cohort ? c.cohortOwnership !== null && c.cohortOwnership<=15 :
        c.ownership < byId.get(w.lineup.captainId)!.ownership))
      .sort((a,b)=>risk(b).pHaul-risk(a).pHaul || risk(b).mean-risk(a).mean || a.id-b.id)[0];
    const captaincy = {highestXPts:w.lineup.captainId, balanced:w.lineup.captainId, conservative:safest?.id ?? null,
      differential:differential?.id ?? null, vice:w.lineup.viceId, candidates};
    const transfers = w.moves.map(move => {
      const out = describe(move.outId,w.gw), incoming = describe(move.inId,w.gw);
      const remaining = result.gws.filter(g => g>=w.gw);
      return {out,incoming,sellTenths:w.sellingPricesBefore[move.outId],buyTenths:incoming.priceTenths,
        remainingHorizonPlayerGain:round(remaining.reduce((s,g)=>s+result.forecastByGw[g][move.inId]-result.forecastByGw[g][move.outId],0))};
    });
    if (w.chip !== 'fh') { permanent = [...w.squad]; permanentBank = w.bankAfter; }
    return {gw:w.gw, deadline:snapshot.gameweeks.find(g=>g.id===w.gw)?.deadlineTime,
      currentSquad:before.map(id=>describe(id,w.gw)), bankBefore:beforeBank, transfers,
      finalSquad:w.squad.map(id=>describe(id,w.gw)), permanentSquadAfter:permanent.map(name), permanentBankAfter:permanentBank,
      starters:w.lineup.starters.map(id=>describe(id,w.gw)), bench:w.lineup.bench.map(id=>describe(id,w.gw)),
      formation:w.lineup.formation, captain:describe(w.lineup.captainId,w.gw), vice:describe(w.lineup.viceId,w.gw),
      chip:w.chip ?? null, chipLabel:w.chip?chipNames[w.chip]:'Hold',
      chipGainVsSameSquad:w.chip==='bb'||w.chip==='tc'?round(w.lineup.totalXPts-noChip.totalXPts):null,
      ftBefore:w.ftBefore, ftAfter:w.ftAfter, bankAfter:w.bankAfter, hitCost:w.hitCost,
      fixedHoldLineup, fixedHoldXPts:fixed.totalXPts, gainVsFixedHold:round(w.netXPts-fixed.totalXPts),
      captaincy, expectedStarterPoints:w.lineup.xiXPts, expectedCaptainBonus:w.lineup.captainXPts,
      expectedBenchPoints:w.chip==='bb' ? w.lineup.benchXPts : (w.lineup.autosubXPts ?? 0),
      xPts:w.netXPts, holdThisWeekXPts:hold.totalXPts, deltaVsHoldThisWeek:round(w.netXPts-hold.totalXPts)};
  });
  const horizonSummary = [...new Set([1, Math.min(2, rows.length), rows.length])].map(count=>{
    const segment=rows.slice(0,count);
    return {weeks:count,throughGw:segment.at(-1)!.gw,hits:segment.reduce((s,w)=>s+w.hitCost,0),
      expectedPoints:round(segment.reduce((s,w)=>s+w.xPts,0)),
      fixedHoldXPts:round(segment.reduce((s,w)=>s+w.fixedHoldXPts,0)),freeTransfersAfter:segment.at(-1)!.ftAfter};
  });
  const firstWeek = rows[0];
  const startingExposure = firstWeek.starters.flatMap(p=>{
    const observed=cohortPlayers.get(p.id);
    if (!observed) return [];
    const multiplier=p.id===firstWeek.captain.id?(firstWeek.chip==='tc'?3:2):1;
    return [{id:p.id,name:p.name,multiplier,ownership:observed.ownership,effectiveOwnership:observed.effectiveOwnership,
      exposurePoints:round(100*multiplier-observed.effectiveOwnership)}];
  });
  const settledScores = snapshot.gameweeks.filter(g=>g.finished && g.dataChecked && g.id>=entry.startedEvent);
  const comparableHistory = entry.history.event===completedGw && settledScores.length>0;
  const averageComparison = {
    throughGw:completedGw || null,
    gameweeks:settledScores.length,
    managerPointsPerWeek:comparableHistory ? round(entry.history.totalPoints/settledScores.length) : null,
    overallPointsPerWeek:settledScores.length
      ? round(settledScores.reduce((sum,g)=>sum+g.averageEntryScore,0)/settledScores.length) : null,
    cohortPointsPerWeek:comparableHistory && context.cohort?.meanPoints!==undefined && entry.startedEvent===1
      ? round(context.cohort.meanPoints/settledScores.length) : null,
  };
  const cohort = context.cohort && {
    ...context.cohort,
    pointsOutsideCutoff: context.cohort.cutoffPoints===undefined || entry.history.event!==completedGw ? null :
      Math.max(0,context.cohort.cutoffPoints-entry.history.totalPoints),
    coveredStarters:startingExposure.length,
    templateStarters:startingExposure.filter(p=>p.ownership>=50).length,
    openingXIExposure:startingExposure,
    openingTransferExposure:result.options.filter(o=>o.feasible!==false).map(o=>({label:o.label,
      transitions:o.transfers.map(move=>({out:name(move.outId),incoming:name(move.inId),
        outgoingEO:cohortPlayers.get(move.outId)?.effectiveOwnership??null,
        incomingEO:cohortPlayers.get(move.inId)?.effectiveOwnership??null}))})),
  };
  const holdTotal=round(rows.reduce((sum,w)=>sum+w.fixedHoldXPts,0));
  const total=round(rows.reduce((sum,w)=>sum+w.xPts,0));
  const considerations=buildPlayerConsiderations(snapshot, result.gws.length);
  if(v2History) for(const p of considerations.players) for(const w of p.weeks) w.xPts=result.forecastByGw[w.gw]?.[p.id]??null;
  return {playerConsiderations:considerations,entryId:entry.id, teamName:entry.teamName, season:snapshot.meta.season, currentGameweek:snapshot.meta.currentEventId, computedAt:asOf.toISOString(), snapshotAt:snapshot.meta.generatedAt,
    horizon:result.gws, currentRank:entry.overallRank, currentPoints:entry.overallPoints,
    completedTransfers: completed?.moves.map(move => ({
      ...move, gw: completed.gameweek, out: describe(move.outId,next), incoming: describe(move.inId,next),
    })) ?? [],
    stateBasis:completedState?'manager-confirmed completed transfers applied to the verified public squad':confirmedState?'manager-confirmed state':'last public deadline state; unpublished transfers/chips and some inferred selling prices may not be reflected',
    goalkeeperPolicy, fixtureOpportunities, horizonSummary, cohort, averageComparison, teamNews:context.teamNews,
    openingTransferDecision:result.strategy.openingTransferDecision,
    personalAdvisor:result.personalAdvisor,
    forecastEngine:{name:v2History?V2_MINUTES_MODEL:'VORTEX incumbent mechanistic',candidatePlayers:v2History?players.filter(p=>factorFeatures(v2History.get(p.id)??[],next)!==null).length:0,totalPlayers:players.length},
    playerProjectionUniverse:result.gws.flatMap(gw=>players.map(p=>({playerId:p.id,gameweek:gw,xPts:result.forecastByGw[gw][p.id]}))),
    teamRating:{basis:'Hold xPts divided by strongest feasible tested no-chip continuation; not a global squad optimum.',holdNetXPts:holdTotal,bestTestedNetXPts:Math.max(holdTotal,...result.options.filter(o=>o.feasible!==false).map(o=>o.horizonXPts)),
      efficiencyPct:holdTotal>0?round(100*holdTotal/Math.max(holdTotal,...result.options.filter(o=>o.feasible!==false).map(o=>o.horizonXPts))):null},
    openingTransferRisk:result.monteCarlo.paths.find(path=>path.id==='opening_move')?.vsReference,
    goalkeeperComparison: [...new Set([goalkeeperPolicy.primary.id, ...goalkeeperPolicy.transfers.incomingIds])].map(id => {
      const weeks = result.gws.map(gw => describe(id, gw));
      return { id, name:name(id), priceTenths:byId.get(id)!.cost,
        status:byId.get(id)!.status, chance:byId.get(id)!.chance,
        totalXPts:round(weeks.reduce((sum, week) => sum + week.xPts, 0)),
        weeks:weeks.map((week,i)=>({gw:result.gws[i],xPts:week.xPts,fixtures:week.fixtures})) };
    }).sort((a,b)=>b.totalXPts-a.totalXPts || a.id-b.id),
    chipHistoryKnown:chipsUsed!==undefined, totalXPts:total, noTransferNoChipXPts:holdTotal, gainVsHold:round(total-holdTotal),
    latestGameweek:{...entry.history, previousOverallRank:entry.previousOverallRank},
    openingState:{squad:ids,bankTenths:bank,freeTransfers:ft,sellingPrices,chipsUsed:chipsUsed??null},
    simulation:result.monteCarlo,
    openingAlternatives:result.options,
    chipTiming:result.strategy.chipTiming && {
      chip:result.strategy.chipTiming.chip,
      preferred:result.strategy.chipTiming.preferred,
      playNowXPts:result.strategy.chipTiming.playNow.expectedPoints,
      deferXPts:result.strategy.chipTiming.defer.expectedPoints,
      gainInDiscountedObjective:result.strategy.chipTiming.gainPlayNow,
    },
    strategySearch:result.strategy.search, searchGameweeks:result.strategy.horizon,
    noChipTransferAlternative:result.transferWeeks.map(w=>({gw:w.gw, transfers:w.moves.map(m=>({sell:name(m.outId),buy:name(m.inId)})),xPts:w.netXPts,hitCost:w.hitCost})),
    warnings:[...result.warnings,...(next<=19&&result.gws.some(g=>g>19)?['New-half chips reserved until reset; reconsider with the full second-half opportunity set.']:[]),'V2 paired probabilities are model estimates, not calibrated green-arrow or rank probabilities. Price movement is tracked as budget, not converted to points without evidence.'], assumptions:[...result.monteCarlo.assumptions,'Fixed prices; transfer activity is observed, not a price-rise prediction. Check effective sale values, live squad and club press conferences before every deadline. Future blanks/doubles can change; preserve flexibility and reassess chips. Rank is historical, not forecast.'],
    chipOptions:result.chipSimulations.map(c=>({chip:c.chip,available:c.available,bestGw:c.bestGw,bestGain:c.bestGain,expiresGw:c.expiresGw,verdict:c.verdictLine})), chipSchedule:result.strategy.schedule,
    weeks:rows};
}
const personalLeagues = [903366, 134517, 618583];
async function readMiniLeagues(base: string, entry: EntryData, openingSquad: readonly number[]) {
  if (entry.id !== 145784) return [];
  return Promise.all(personalLeagues.map(async id => {
    const sourceUrl = base + '/api/vortex/league/' + id;
    try {
      const league = await get<LeagueData>(sourceUrl, 15_000);
      const age = Date.now() - Date.parse(league.provenance?.sourceCapturedAt ?? league.generatedAt);
      if (league.id !== id || league.provenance?.kind !== 'official' || !league.provenance.requestedIdVerified ||
          !Number.isFinite(age) || age < 0 || age > 30 * 60_000) throw new Error('Official league standings unavailable');
      const own = league.standings.find(row => row.entry === entry.id);
      const lead = league.standings.find(row => row.rank === 1);
      const rival = own?.rank === 1 ? league.standings.find(row => row.rank === 2) : lead;
      let rivalSquad = null;
      if (rival) {
        const rivalEntry = await get<EntryData>(base + '/api/vortex/entry/' + rival.entry, 10_000).catch(() => null);
        if (rivalEntry?.id === rival.entry && rivalEntry.provenance?.kind === 'official' &&
            rivalEntry.provenance.requestedIdVerified && ['live','cache'].includes(rivalEntry.source) &&
            Date.now() - Date.parse(rivalEntry.provenance.sourceCapturedAt ?? rivalEntry.generatedAt) >= 0 &&
            Date.now() - Date.parse(rivalEntry.provenance.sourceCapturedAt ?? rivalEntry.generatedAt) <= 30 * 60_000 && rivalEntry.currentEvent === entry.currentEvent && rivalEntry.picks.length === 15) {
          const players = new Set(openingSquad);
          const names = new Map(rivalEntry.players.map(p => [p.id, p.name]));
          rivalSquad = {
            entryAt: rivalEntry.provenance.sourceCapturedAt ?? rivalEntry.generatedAt,
            squad:rivalEntry.picks.map(p => ({id:p.element,name:names.get(p.element)??null,position:p.position})),
            gameweek: rivalEntry.currentEvent,
            sourceUrl: base + '/api/vortex/entry/' + rival.entry,
            sharedCount: rivalEntry.picks.filter(p => players.has(p.element)).length,
            distinctPlayers: rivalEntry.picks.filter(p => !players.has(p.element)).map(p => ({id:p.element,name:names.get(p.element)??null})),
            captain: rivalEntry.picks.find(p => p.isCaptain)?.element ?? null,
            chipsPlayed: rivalEntry.chipsUsed ?? null,
          };
        }
      }
      return {id, sourceUrl, name:league.name, observedAt:league.provenance.sourceCapturedAt ?? league.generatedAt, leaderPoints:lead?.total??null,
        rank:own?.rank??null, previousRank:own?.lastRank??null, points:own?.total??null,
        rival:rival?{id:rival.entry,name:rival.entryName,points:rival.total,rank:rival.rank,
          pointsAhead:own?rival.total-own.total:null,squad:rivalSquad}:null};
    } catch {
      return {id, sourceUrl, name:null, observedAt:null, leaderPoints:null, rank:null, previousRank:null, points:null, rival:null};
    }
  }));
}

export type Report = ReturnType<typeof buildFiveWeekPlan> & {
  referenceChecks?: Awaited<ReturnType<typeof checkPersonalReferences>>;
  ownershipScenarios?: { playerId:number; playerName:string; assumedBuyTenths:number; alternatives:{ outgoingId:number; outgoingName:string; horizonXPts:number; gainVsHold:number; openingAction:string; freeTransfers:number; bankTenths:number }[] };
  historicalEvidence?: Awaited<ReturnType<typeof currentPersonalEvidence>> | null;
  publicStrategy?: {gameweek:number;checkedDate:string;observations:{type:string;source:string;publishedDate:string;url:string;summary:string}[]}|null;
  managerTracking?: {gameweek:number;checkedAt:string;expected:number;captured:number;repeatTop10k:number;mostBought:{player:string;count:number}[];mostSold:{player:string;count:number}[];captains:{playerId:number;count:number}[];squadOwnership?:{playerId:number;player:string;managers:number;ownershipPct:number}[];normalDecisionHistory?:{observations:number;rolls:number;hitWeeks:number;hitPointsPaid:number};provenDecisionHistory?:{observations:number;rolls:number;hitWeeks:number;hitPointsPaid:number}} | null;
  rankCheckpoint?: {gameweek:number;projectedNetPoints:number;fixedHoldPoints:number;observedGap:number|null;probabilityOfTarget:null};
  rankGoal?: { targetRank: number; targetGw: number; observation: RankGoalObservation | null };
  history?: {gw:number;points:number;hitCost:number;overallRank:number|null}[];
  publicStateEvidence?: Awaited<ReturnType<typeof verifyPublicEntry>>['publicStateEvidence'];
  miniLeagues?: Awaited<ReturnType<typeof readMiniLeagues>>;
  provenance?: {
    revision: string | null;
    modelVersion: string;
    snapshotId: string;
    snapshotSource: string;
    entryAt: string;
    entrySourceUrl: string;
    forecastInputs: { localModel: string; minutesHistorySha256?: string; importedFileDate: string | null; importedPlayerWeeks: number; localPlayerWeeks: number; independentExternalModelsVerified: number };
  };
};
export function renderText(r: Report): string {
  type PlayerRow = Report['weeks'][number]['captain'];
  const num = (value: number | null | undefined, digits=2) => value == null ? 'unavailable' : value.toFixed(digits);
  const percent = (value: number | null | undefined) => value == null ? 'unavailable' : (100*value).toFixed(1)+'%';
  const fixture = (p: PlayerRow) => p.fixtures.map(f => f.opponent+' '+(f.home?'H':'A')+' (FDR '+f.fdr+(f.managerRisk ? ', hard opponent' : '')+')').join(' / ') || 'Blank';
  const alreadyMade = (r.completedTransfers ?? []).flatMap((move, i) => [
    ...(i === 0 ? ['','**Transfers already made**',''] : []),
    '- GW'+move.gw+' · '+move.out.name+' → '+move.incoming.name+' · sold £'+(move.sellTenths/10).toFixed(1)+'m · bought £'+(move.buyTenths/10).toFixed(1)+'m',
  ]);
  if (alreadyMade.length) alreadyMade.push('', 'Opening bank £'+(r.openingState.bankTenths/10).toFixed(1)+'m · '+r.openingState.freeTransfers+' free transfer(s) left.');
  const lines = ['# FPL VORTEX '+r.horizon.length+'-gameweek plan', ...alreadyMade, '', r.teamName+' · entry '+r.entryId+' · '+r.season+' · GW'+r.horizon.join(', GW'),
    '', 'Generated '+r.computedAt+' UTC. Snapshot '+r.snapshotAt+'.', '', 'Squad basis — '+r.stateBasis+'.',
    '', '**'+num(r.totalXPts)+' expected points after hits** across the displayed weeks. Keeping the opening squad and saving every chip projects '+num(r.noTransferNoChipXPts)+'. The difference is '+num(r.gainVsHold)+' points. Expected points include legal automatic substitutions and vice-captain fallback.', '',
    '## 1. Performance audit', '', 'Latest published total '+r.currentPoints+' points, overall rank '+r.currentRank+'.'];
  if(r.ownershipScenarios) {
    const s=r.ownershipScenarios;
    lines.push('', 'Manager-reported ownership: '+s.playerName+'. The public squad does not include him. The primary roadmap remains a public-state baseline, not a confirmed current-squad plan.',
      'Conditional scenarios below assume one free transfer at the observed current market price £'+money(s.assumedBuyTenths)+'m and inferred public sale prices. Actual outgoing player and transaction prices are unknown.', '',
      '| Assumed outgoing | Net horizon xPts | Gain vs holding scenario | Next recommended action | Bank | FT |','|---|---:|---:|---|---:|---:|');
    for(const a of s.alternatives) lines.push('| '+[a.outgoingName,num(a.horizonXPts),num(a.gainVsHold),a.openingAction,'£'+money(a.bankTenths)+'m',a.freeTransfers].join(' | ')+' |');
    if(!s.alternatives.length) lines.push('No legal single-free-transfer scenario at the current price was found.');
    lines.push('');
  }
  if (r.history?.length) {
    lines.push('', '| GW | Points before hits | Hits | Overall rank | Rank movement |', '|---:|---:|---:|---:|---|');
    r.history.forEach((w,i) => {
      const previous=r.history?.[i-1]?.overallRank;
      const change=previous==null||w.overallRank==null?null:previous-w.overallRank;
      lines.push('| '+[w.gw,w.points,w.hitCost,w.overallRank??'unknown',change==null?'unavailable':change>0?'Green '+change:change<0?'Red '+Math.abs(change):'Level'].join(' | ')+' |');
    });
  } else lines.push('', 'GW'+r.latestGameweek.event+' returned '+r.latestGameweek.points+' points with '+r.latestGameweek.eventTransfersCost+' in hits and '+r.latestGameweek.pointsOnBench+' on the bench.');
  lines.push('', 'Historical advice, realised gain versus hold and forecast error require a settled pre-deadline recommendation. Official manager results alone cannot establish these.',
    '', '## 2. Transfer analysis', '', '| GW | Selected action | Hit | Net xPts | Gain vs opening XV | Gain vs rolling from that week |',
    '|---:|---|---:|---:|---:|---:|');
  for (const w of r.weeks) lines.push('| '+[w.gw,w.transfers.map(t=>t.out.name+' → '+t.incoming.name).join(', ')||'Roll',w.hitCost,num(w.xPts),num(w.gainVsFixedHold),num(w.deltaVsHoldThisWeek)].join(' | ')+' |');
  lines.push('', 'Search horizon GW'+r.searchGameweeks.join(', GW')+'.', '', 'The opening-XV gains add up to the fixed-squad comparison across the reported gameweeks. Rolling from a later week retains earlier decisions. Free-transfer option value is part of search ranking only.',
    '', '### Opening alternatives', '');
  lines.push('Active forecast engine: '+r.forecastEngine.name+'; '+r.forecastEngine.candidatePlayers+'/'+r.forecastEngine.totalPlayers+' players with trained minutes features.','');
  lines.push('Team forecast coverage: '+r.playerProjectionUniverse.length+' player-gameweek projections; '+r.horizon.length+' gameweeks. Hold rating: '+num(r.teamRating.efficiencyPct)+'% of best tested no-chip continuation (not a global optimum).','');
  if(r.publicStrategy){lines.push('### Public strategy evidence (not confirmed moves)','');for(const o of r.publicStrategy.observations)lines.push('- '+o.source+' ('+o.publishedDate+', '+o.type+'): '+o.summary+' [Source]('+o.url+')');lines.push('');}
  if(r.personalAdvisor){
    const a=r.personalAdvisor;
    lines.push('### VORTEX V2 roll / transfer / hit','',
      '**Verdict: '+a.recommended+'**. Roll continuation: '+num(a.rollExpectedPoints)+' net xPts. Extra banked FT policy estimate '+num(a.ftValueNextGw)+' xPts.',
      '10,000 paired simulations; free transfers require >0.75 net EV and ≥55% wins; hits >1.5 and ≥60%. 80% intervals describe simulated outcomes, not a guarantee.','',
      '| Move | Gross discounted XI gain | Hit | FT value | Risk penalty | Net EV | P(win vs roll) | 80% gain interval | Pass |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---|',
      '| Roll | 0 | 0 | 0 | 0 | 0 | baseline | 0 | baseline |');
    for(const c of a.candidates)lines.push('| '+[c.label,num(c.gross),c.hit,num(c.ftCost),num(c.stackCost+c.varianceCost),num(c.netEV),percent(c.probWin),num(c.interval80[0])+' to '+num(c.interval80[1]),c.eligible?'Yes':'No'].join(' | ')+' |');
    lines.push('');
  }
  const opening=r.openingTransferDecision;
  if (opening && !r.personalAdvisor) lines.push('', 'Opening transfer decision — '+(opening.rolled?'ROLL':'TRANSFER')+
    '. Moving projects '+num(opening.gain)+' net points over rolling and reoptimising. Minimum margin '+num(opening.minimumGain)+'.', '');
  if (r.openingTransferRisk) lines.push('Paired simulations for moving versus rolling · win '+percent(r.openingTransferRisk.probWin)+
    ' · tie '+percent(r.openingTransferRisk.probTie)+' · loss '+percent(r.openingTransferRisk.probLoss)+
    ' · 10th-percentile gain '+num(r.openingTransferRisk.deltaP10)+' points.', '');
  for (const option of r.openingAlternatives) lines.push('- '+option.label+' · '+(option.feasible===false?'unavailable':num(option.horizonXPts))+' projected horizon points · '+option.hitCost+' opening hit points. '+option.why);
  const keeper = r.goalkeeperPolicy;
  lines.push('', '### Goalkeeper decision', '', keeper.reason,
    '', keeper.primary.name+' has '+keeper.primary.starts+' starts across '+keeper.primary.clubMatches+' completed fixtures for his current club. '+
    'Normal transfers leave '+keeper.reserve.name+' in the reserve slot. A replacement needs at least 80% observed starts across five or more club fixtures.',
    '', '### Goalkeeper expected points', '',
    'The full goalkeeper comparison is in JSON. This table shows the incumbent and the five regular starters with the highest individual projections. Availability, budget and squad fit still affect transfer eligibility.', '',
    '| Goalkeeper | Price | '+r.horizon.map(gw=>'GW'+gw).join(' | ')+' | Total xPts |',
    '|---|---:|'+r.horizon.map(()=> '---:').join('|')+'|---:|');
  for (const alternative of [
    ...r.goalkeeperComparison.filter(g=>g.id===keeper.primary.id),
    ...r.goalkeeperComparison.filter(g=>g.id!==keeper.primary.id).slice(0,5),
  ]) lines.push('| '+[alternative.name,'£'+money(alternative.priceTenths)+'m',
    ...alternative.weeks.map(w=>num(w.xPts)),num(alternative.totalXPts)].join(' | ')+' |');
  lines.push('', '### Fixture targets', '',
    'Arsenal, Liverpool and Manchester City are flagged as hard opponents at either venue. Attack and clean-sheet targets are ranked separately among other opponents. Player xPts still use the existing forecast inputs.', '',
    '| GW | Highest team scoring forecast | Highest team clean-sheet forecast |','|---:|---|---|');
  for (const w of r.fixtureOpportunities) {
    const match = (f:typeof w.attack[number])=>f.team+' vs '+f.opponent+' '+(f.home?'(H)':'(A)');
    lines.push('| '+w.gw+' | '+(w.attack.map(f=>match(f)+' '+num(f.expectedGoals)+' goals').join(', ')||'unavailable')+
      ' | '+(w.cleanSheet.map(f=>match(f)+' '+percent(f.cleanSheet)).join(', ')||'unavailable')+' |');
  }
  lines.push('', '### Chip timing and long-term strategy', '');
  for (const c of r.chipOptions) lines.push('- '+c.chip+' · '+(r.chipHistoryKnown?(c.available?'available':'unavailable'):'inventory unknown')+' · '+c.verdict);
  if (r.chipTiming) lines.push('', 'Joint continuation with the chip now '+num(r.chipTiming.playNowXPts)+' xPts, deferred '+num(r.chipTiming.deferXPts)+' xPts, over the search horizon. Preferred timing '+r.chipTiming.preferred+'.');
  lines.push('', 'No-chip transfer path — '+r.noChipTransferAlternative.map(w=>'GW'+w.gw+' '+(w.transfers.map(t=>t.sell+' → '+t.buy).join(', ')||'roll')+' ('+num(w.xPts)+' xPts)').join(' · '),
    '', '## 3. Team news and risk', '', 'Official player flags were retrieved with the snapshot at '+r.snapshotAt+'. Per-fixture starts and 60-minute estimates use the same minutes inputs as the planner. Press-conference coverage and price-change probabilities are unavailable in this run.', '');
  for (const item of r.teamNews) lines.push('- Confirmed input for player '+item.playerId+' through GW'+item.throughGw+
    ' · '+item.chance+'% availability · observed '+item.observedAt+' · '+item.source);
  lines.push('', ...r.horizonSummary.map(h=>'Through GW'+h.throughGw+' ('+h.weeks+' weeks): '+num(h.expectedPoints)+
    ' net xPts, '+num(h.fixedHoldXPts)+' fixed hold xPts, '+h.hits+' hits, '+h.freeTransfersAfter+' free transfers after.'), '');
  const owned=r.weeks[0].currentSquad;
  const flags=owned.filter(p=>p.status!=='a' || (p.chance!=null && p.chance<100) || p.news);
  if (!flags.length) lines.push('The official feed lists no injury or suspension news for the opening squad.');
  for (const p of flags) lines.push('- '+p.name+' · '+p.status+' · '+(p.chance==null?'no percentage supplied':p.chance+'% availability')+' · '+(p.news||'no published detail')+' · '+(p.newsAdded??'news date unavailable'));
  lines.push('', 'Reassess the plan if a deadline, fixture assignment, availability flag, price or effective selling price changes.', '',
    '## 4. Statistical deep dive', '', 'Opening squad season totals and first-week forecasts. Clean-sheet estimates refer to the team for each fixture. Individual FPL awards also depend on minutes.', '',
    '| Player | xG | xA | xGI | Threat | Def. contributions | Form | xMin | P(start) per fixture | Team CS | Fixture |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|');
  for (const p of owned) lines.push('| '+[p.name,num(p.xG),num(p.xA),num(p.xGI),p.threat,p.defensiveContributions,p.form,p.localExpectedMinutes,percent(p.perFixtureStartProbability),p.teamCleanSheetByFixture.map(f=>percent(f.probability)).join(' / ')||'—',fixture(p)].join(' | ')+' |');
  lines.push('', '## 5. Captaincy recommendation', '', 'Balanced and highest-xPts choices use the projected XI. The conservative and differential alternatives use paired simulations with the vice-captain fallback. Promoting the planned vice swaps the armbands. Unmultiplied outcome ranges and probabilities refer to the armband holder who scores. Differentials need a 75% modelled start chance. With a supplied cohort, differential captain options have at most 15% observed cohort ownership. Otherwise the comparison uses global ownership. Observed ownership does not predict future captains.', '',
    '| GW | Recommended | Vice | Conservative | Differential | xPts | P10–P90 | P(≤2) | P(≥9) | Vice takes over |', '|---:|---|---|---|---|---:|---|---:|---:|---:|');
  for (const w of r.weeks) {
    const find=(id:number|null)=>w.captaincy.candidates.find(c=>c.id===id);
    const c=find(w.captain.id)?.withVice;
    lines.push('| '+[w.gw,w.captain.name,w.vice.name,find(w.captaincy.conservative)?.name??'unavailable',find(w.captaincy.differential)?.name??'none',num(w.captain.xPts),c?c.p10+'–'+c.p90:'unavailable',percent(c?.pBlank),percent(c?.pHaul),percent(c?.pViceActive)].join(' | ')+' |');
  }
  lines.push('', '## 6. Overall rank and mini-league intelligence', '',
    'Settled points per gameweek through GW'+(r.averageComparison.throughGw??'unavailable')+' · you '+num(r.averageComparison.managerPointsPerWeek)+
    ' · all managers '+num(r.averageComparison.overallPointsPerWeek)+' · supplied cohort '+num(r.averageComparison.cohortPointsPerWeek)+'.','');
  if (r.referenceChecks) lines.push('Settled GW'+r.referenceChecks.settledGw+' reference checks: FPL Core '+r.referenceChecks.fplCore.status+'; spreadsheet '+r.referenceChecks.spreadsheet.status+'; direct Opta '+r.referenceChecks.opta.status+'. See settled-reference-checks.json for agreement and mismatches.','');
  if (r.rankGoal) {
    const goal=r.rankGoal, observed=goal.observation;
    if(r.rankCheckpoint) lines.push('Checkpoint GW'+goal.targetGw+': '+num(r.rankCheckpoint.projectedNetPoints)+' projected net points versus '+num(r.rankCheckpoint.fixedHoldPoints)+' hold. Current gap '+num(r.rankCheckpoint.observedGap)+' pts. Required outperformance per remaining GW '+(r.rankCheckpoint.observedGap==null?'unavailable':num(r.rankCheckpoint.observedGap/r.weeks.filter(w=>w.gw<=goal.targetGw).length))+'. Moving future cutline and P(green arrow) require representative cohort data; no probability asserted.','');
    if(r.managerTracking){const m=r.managerTracking;lines.push('Pinned elite leaderboard cohort GW'+m.gameweek+': '+m.captured+'/'+m.expected+' verified teams; '+m.repeatTop10k+' have at least two past top-10k finishes. Descriptive, not a forecast input.', 'Most bought: '+m.mostBought.slice(0,5).map(x=>x.player+' ('+x.count+')').join(', ')+'. Most sold: '+m.mostSold.slice(0,5).map(x=>x.player+' ('+x.count+')').join(', ')+'.','');
      if(m.squadOwnership)lines.push('Elite squad ownership (not rank-specific EO): '+m.squadOwnership.slice(0,8).map(x=>x.player+' '+x.ownershipPct+'%'+(r.openingState.squad.includes(x.playerId)?' (owned)':' (not owned)')).join(', ')+'.','');
      if(m.normalDecisionHistory){const h=m.normalDecisionHistory;lines.push('Published normal decisions: '+h.rolls+'/'+h.observations+' rolls ('+percent(h.observations?h.rolls/h.observations:null)+'); '+h.hitWeeks+' hit weeks, '+h.hitPointsPaid+' hit points paid. Hit ROI requires a valid counterfactual.','');}
      if(m.provenDecisionHistory){const h=m.provenDecisionHistory;lines.push('Repeat top-10k subset: '+h.rolls+'/'+h.observations+' rolls; '+h.hitWeeks+' hit weeks. Do not use cohort ownership alone as a transfer recommendation.','');}
    }
    if(r.historicalEvidence){const h=r.historicalEvidence;lines.push('Frozen incumbent model audit (not V2 candidate calibration): '+h.forecast.gameweeks.length+' GWs, '+(h.forecast.vortex?.n??0)+' matched player/GWs; RMSE '+num(h.forecast.vortex?.rmse)+' vs official '+num(h.forecast.official?.rmse)+', MAE '+num(h.forecast.vortex?.mae)+' vs official '+num(h.forecast.official?.mae)+'. '+h.forecast.verdict+'.','Previous policy: '+h.baseline.joint.wins+'/'+h.baseline.joint.sampleSize+' wins vs hold, '+h.baseline.joint.netPoints+' pts. Transfer-only: '+h.baseline.transferOnly.wins+'/'+h.baseline.transferOnly.sampleSize+' wins, '+h.baseline.transferOnly.netPoints+' pts. V2 replay: '+h.guarded.joint.wins+'/'+h.guarded.joint.sampleSize+' wins, '+h.guarded.joint.ties+' ties, '+h.guarded.joint.losses+' losses, '+h.guarded.joint.netPoints+' pts. Retrospective independent-week comparisons, not proof of superiority; ≥30 GW decisions needed.','');}
    else if(r.historicalEvidence===null)lines.push('Historical decision evidence unavailable; no win rate invented.','');

    lines.push('Rank objective: top '+goal.targetRank.toLocaleString('en-GB')+' by GW'+goal.targetGw+'.',
      observed?'Official current cutline through GW'+observed.gameweek+': '+observed.cutoffPoints+' points; gap '+(r.currentPoints===null?'unavailable':Math.max(0,observed.cutoffPoints-r.currentPoints))+' points. Source: '+observed.source:'Official current cutline unavailable.',
      'Objective proxy: maximize undiscounted expected net points over the selected horizon. A future rank probability requires a validated moving field-score distribution; no probability of reaching the target is asserted.', '');
  }
  if (r.cohort) {
    lines.push('Top-10k observation from GW'+r.cohort.gameweek+', sample '+r.cohort.sampleSize+
      ', observed '+r.cohort.observedAt+'. Gap to the supplied cutline '+(r.cohort.pointsOutsideCutoff??'unavailable')+' points.', '',
      'Exposure compares the planned opening XI against past observed effective ownership. The cohort covered '+
      r.cohort.coveredStarters+' of 11 starters. Template starters with at least 50% cohort ownership: '+r.cohort.templateStarters+'.', '',
      '| Starter | Cohort ownership | Observed EO | Planned multiplier minus EO |','|---|---:|---:|---:|');
    for (const row of r.cohort.openingXIExposure) lines.push('| '+[row.name,row.ownership+'%',row.effectiveOwnership+'%',row.exposurePoints+' pp'].join(' | ')+' |');
    lines.push('', 'Observed EO for transfer alternatives', '');
    for (const option of r.cohort.openingTransferExposure) for (const row of option.transitions) {
      lines.push('- '+row.out+' '+(row.outgoingEO===null?'EO unavailable':row.outgoingEO+'% EO')+
        ' → '+row.incoming+' '+(row.incomingEO===null?'EO unavailable':row.incomingEO+'% EO'));
    }
    lines.push('', 'Source: '+r.cohort.source,'');
  } else lines.push('Top-10k cutline and cohort exposure are unavailable without a dated cohort input.','');
  for (const l of r.miniLeagues??[]) {
    lines.push('### '+(l.name??'League '+l.id), '', 'Rank '+(l.rank??'unavailable')+' · points '+(l.points??'unavailable')+' · leader '+(l.leaderPoints??'unavailable')+' · observation '+(l.observedAt??'unavailable')+'.');
    if (l.rival) {
      const q=l.rival.squad;
      lines.push('', 'Rival '+l.rival.name+' · points ahead of you '+(l.rival.pointsAhead??'unknown')+' · shared players '+(q?.sharedCount??'unavailable')+'.');
      if (q) {
        const cn=q.squad.find(p=>p.id===q.captain)?.name??'unavailable';
        lines.push('', 'Published rival-only players — '+(q.distinctPlayers.map(p=>p.name??'#'+p.id).join(', ')||'none')+'. Recorded captain '+cn+'.');
        const rivalIds=new Set(q.squad.map(p=>p.id));
        for (const t of r.weeks[0].transfers) lines.push('- Buying '+t.incoming.name+(rivalIds.has(t.incoming.id)?' covers a published rival holding.':' adds a player absent from this rival’s last published squad.'));
      }
    }
    lines.push('', l.sourceUrl, '');
  }
  lines.push('Future rival moves, effective ownership and league win probabilities are unverified. The default selection maximises the planner’s football objective.', '',
    '## 7. Rolling five-gameweek final team selection', '');
  for (const w of r.weeks) {
    lines.push('## GW'+w.gw+' — deadline '+w.deadline,'', 'Opening XV — '+w.currentSquad.map(p=>p.name).join(', ')+'.',
      '', 'Bank £'+money(w.bankBefore)+'m → £'+money(w.bankAfter)+'m · free transfers '+w.ftBefore+' → '+w.ftAfter+' next week · '+w.hitCost+' hit points.');
    if (!w.transfers.length) lines.push('', 'Roll. The selected continuation keeps the available squad and transfer flexibility.');
    for (const t of w.transfers) lines.push('', 'Sell '+t.out.name+' (£'+money(t.sellTenths)+'m), buy '+t.incoming.name+' (£'+money(t.buyTenths)+'m). '+t.out.name+' projects '+num(t.out.xPts)+' against '+fixture(t.out)+'. '+t.incoming.name+' projects '+num(t.incoming.xPts)+' against '+fixture(t.incoming)+', with '+t.incoming.localExpectedMinutes+' expected minutes. Their remaining-horizon player difference is '+num(t.remainingHorizonPlayerGain)+' xPts. The weekly XI comparison includes funding moves, bench and hits.');
    lines.push('', 'Final XV — '+w.finalSquad.map(p=>p.name).join(', ')+'.','', '**XI ('+w.formation+')** — '+w.starters.map(p=>p.name+' '+num(p.xPts)).join(', ')+'.',
      '', 'Captain '+w.captain.name+' · vice '+w.vice.name+' · chip '+w.chipLabel+'.',
      '', 'Bench (reserve GK first, then outfield priority) — '+w.bench.map(p=>p.name+' '+num(p.xPts)).join(', ')+'.',
      '', 'Net '+num(w.xPts)+' xPts. Fixed opening squad '+num(w.fixedHoldXPts)+' xPts. Recheck minutes, effective prices, bank and team news before this deadline.');
    if (w.chip==='fh') lines.push('', 'Restored permanent squad — '+w.permanentSquadAfter.join(', ')+'. Restored bank £'+money(w.permanentBankAfter)+'m.');
    lines.push('');
  }
  lines.push('## 8. Accountability log','', 'Generated '+r.computedAt+' · team '+r.entryId+' · '+r.season+' · forecast GW'+r.horizon.join(', GW')+'.');
  if (r.provenance) lines.push('', 'Forecast model '+r.provenance.modelVersion+' · Git '+(r.provenance.revision??'unknown')+' · snapshot SHA-256 '+r.provenance.snapshotId+'.',
    '', 'Source '+r.provenance.snapshotSource+' · entry '+r.provenance.entrySourceUrl+' retrieved '+r.provenance.entryAt+'.',
    '', 'Locally projected player-weeks '+r.provenance.forecastInputs.localPlayerWeeks+' · imported means used '+r.provenance.forecastInputs.importedPlayerWeeks+'.');
  const path=r.simulation.paths.find(p=>p.id===r.simulation.recommendedPathId);
  if (path) lines.push('', 'Paired simulation, '+r.simulation.draws+' draws, seed '+r.simulation.seed+'. Mean '+num(path.mean)+', median '+num(path.median)+', SD '+num(path.sd)+', P10 / P25 / P75 / P90 '+[path.p10,path.p25,path.p75,path.p90].join(' / ')+'.',
    '', 'Against hold, simulated win '+percent(path.probBeatsHoldRaw)+', tie '+percent(path.probDrawsHold)+', loss '+percent(path.probLosesHold)+'. Mean positive gain '+num(path.expectedUpsideVsHold)+' and mean downside '+num(path.expectedDownsideVsHold)+' points across all draws.');
  lines.push('', 'Confidence remains uncalibrated. Settle the dated recommendation after official finalisation to compare advice, hold and actual decisions. Future outcomes are pending.',
    '', r.strategySearch, '', ...[...new Set([...r.warnings,...r.assumptions])].map(w=>'- '+w));
  return lines.join('\n')+'\n';
}

async function main() {
  const [id='145784', output='reports/my-team', stateFile] = process.argv.slice(2);
  const contextFile=process.env.VORTEX_PLAN_CONTEXT;
  const evidence:unknown=contextFile ? JSON.parse(await readFile(contextFile,'utf8')) : undefined;
  if(!/^[1-9]\d{0,11}$/.test(id)) throw new Error('Invalid entry ID.');
  const base=(process.env.VORTEX_UPSTREAM_BASE ?? 'https://fplvortex.onrender.com').replace(/\/$/,'');
  const entrySourceUrl = base+'/api/vortex/entry/'+id+'?refresh=1';
  const [snapshotResult,deployedEntry]=await Promise.all([loadPlanningSnapshot(base),get<EntryData>(entrySourceUrl,20_000).catch(()=>null)]);
  const {snapshot,sourceUrl}=snapshotResult;
  const validDeployment=deployedEntry?.id===Number(id)&&deployedEntry.currentEvent===snapshot.meta.currentEventId&&deployedEntry.provenance?.kind==='official'&&deployedEntry.provenance.requestedIdVerified;
  const entry=validDeployment?deployedEntry:await getEntry(id,{snapshot,force:true});
  const actualEntrySourceUrl=validDeployment?entrySourceUrl:(process.env.FPL_API_BASE??'https://fantasy.premierleague.com/api').replace(/\/$/,'')+'/entry/'+id+'/';
  if(entry.id!==Number(id)) throw new Error('Entry identity mismatch.');
  const state=stateFile ? JSON.parse(await readFile(stateFile,'utf8')) : undefined;
  let revision = process.env.GITHUB_SHA ?? null;
  if (!revision) {
    try { revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim(); }
    catch { /* Source exports may not contain Git metadata. */ }
  }
  const verified = state ? null : await verifyPublicEntry(snapshot,entry);
  const completed: CompletedMoves | undefined = process.env.VORTEX_COMPLETED_TRANSFERS?.trim()
    ? JSON.parse(process.env.VORTEX_COMPLETED_TRANSFERS) : undefined;
  const openingEntry=verified?.entry??entry;
  const assumedId=Number(process.env.VORTEX_ASSUMED_OWNED_PLAYER_ID || 0);
  const v2History=await loadV2MinutesHistory(snapshot,snapshot.meta.nextEventId);
  const planned=buildFiveWeekPlan(snapshot,openingEntry,new Date(),state,evidence,completed,v2History);
  // If the manager confirms an incoming player but not the outgoing player or actual prices,
  // enumerate legal one-free-transfer scenarios. Never silently overwrite the verified public squad.
  let ownershipScenarios: Report['ownershipScenarios'];
  if (assumedId && !planned.openingState.squad.includes(assumedId)) {
    if (state || completed) throw Error('Assumed ownership conflicts with the supplied opening state.');
    if (!Number.isSafeInteger(assumedId)) throw Error('Invalid assumed owned player ID.');
    const incoming=snapshot.players.find(p=>p.id===assumedId);
    if (!incoming) throw Error('Assumed owned player is absent from the official roster.');
    const alternatives: NonNullable<Report['ownershipScenarios']>['alternatives']=[];
    for (const pick of openingEntry.picks) {
      const outgoing=snapshot.players.find(p=>p.id===pick.element);
      if (!outgoing||outgoing.position!==incoming.position||pick.sellingPrice==null) continue;
      const sellTenths=Math.round(pick.sellingPrice*10);
      if(openingEntry.history.bank+sellTenths<incoming.cost||openingEntry.freeTransfers<1) continue;
      const simulated:CompletedMoves={gameweek:snapshot.meta.nextEventId,moves:[{outId:outgoing.id,inId:incoming.id,sellTenths,buyTenths:incoming.cost}]};
      const restored=applyCompletedFreeTransfers(snapshot,openingEntry,simulated);
      const counts=new Map<number,number>();
      for(const playerId of restored.squad) {
        const club=snapshot.players.find(p=>p.id===playerId)!.teamId;
        counts.set(club,(counts.get(club)??0)+1);
      }
      if([...counts.values()].some(n=>n>3)) continue;
      const candidate=buildFiveWeekPlan(snapshot,openingEntry,new Date(),undefined,evidence,simulated,v2History);
      alternatives.push({outgoingId:outgoing.id,outgoingName:outgoing.name,horizonXPts:candidate.totalXPts,gainVsHold:candidate.gainVsHold,
        openingAction:candidate.weeks[0].transfers.map(t=>t.out.name+' → '+t.incoming.name).join(', ')||'Roll',
        bankTenths:restored.bankTenths,freeTransfers:restored.freeTransfers});
    }
    ownershipScenarios={playerId:assumedId,playerName:incoming.name,assumedBuyTenths:incoming.cost,alternatives};
  }
  const playerConsiderations = await fetchVerifiedPlayerConsiderations(snapshot.meta.nextEventId, planned.horizon.length);
  const projected = new Map(planned.playerProjectionUniverse.map(row=>[row.playerId+':'+row.gameweek,row.xPts]));
  for(const player of playerConsiderations.players)for(const week of player.weeks){
    const xPts=projected.get(player.id+':'+week.gw);
    if(xPts===undefined)throw Error('Verified transfer market and planner projection roster differ. Refresh and rerun.');
    week.xPts=xPts;
  }
  const report: Report = {
    ...planned,
    ownershipScenarios,
    playerConsiderations,
    publicStateEvidence:verified?.publicStateEvidence,
    provenance: {
      revision,
      modelVersion: (await productionModelVersion())+'-v2-factor-minutes-'+createHash('sha256').update((await Promise.all(['src/lib/repoModel/v2MinutesCoefficients.json','src/lib/repoModel/v2Minutes.ts','scripts/v2-planner-history.ts','src/lib/repoModel/compassPlanner.ts'].map(f=>readFile(f,'utf8')))).join('\n')).digest('hex').slice(0,12),
      snapshotId: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
      snapshotSource: sourceUrl,
      forecastInputs: {localModel:planned.forecastEngine.name,minutesHistorySha256:createHash('sha256').update(JSON.stringify([...v2History])).digest('hex'), importedFileDate:snapshot.meta.repoData?.projectionFileDate ?? null,
        importedPlayerWeeks:0,localPlayerWeeks:snapshot.players.length*planned.horizon.length,independentExternalModelsVerified:0},
      entryAt: entry.provenance?.sourceCapturedAt ?? entry.generatedAt,
      entrySourceUrl:actualEntrySourceUrl,
    },
  };
  const fplBase = (process.env.FPL_API_BASE ?? 'https://fantasy.premierleague.com/api').replace(/\/$/,'');
  const [leagues,history] = await Promise.all([
    readMiniLeagues(base, entry, report.openingState.squad),
    verified?.history ?? get<{current:{event:number;points:number;event_transfers_cost:number;overall_rank:number|null}[]}>(fplBase+'/entry/'+id+'/history/',15_000).catch(()=>null),
  ]);
  const targetRank=Number(process.env.VORTEX_TARGET_RANK ?? 10000);
  if (!Number.isInteger(targetRank) || targetRank<1 || targetRank>1000000) throw new Error('Invalid target rank.');
  const defaultTargetGw=report.horizon[0]<=19?Math.min(19,report.horizon.at(-1)!):report.horizon.at(-1)!;
  const targetGw=Number(process.env.VORTEX_TARGET_GAMEWEEK??defaultTargetGw);
  if(!Number.isInteger(targetGw)||!report.horizon.includes(targetGw))throw Error('Rank target GW must be in planning horizon.');
  report.rankGoal={targetRank,targetGw,observation:await readRankGoal(entry.id,report.averageComparison.throughGw??0,targetRank)};
  const checkpoint=report.weeks.filter(w=>w.gw<=targetGw);
  report.rankCheckpoint={gameweek:targetGw,projectedNetPoints:round(checkpoint.reduce((n,w)=>n+w.xPts,0)),fixedHoldPoints:round(checkpoint.reduce((n,w)=>n+w.fixedHoldXPts,0)),observedGap:report.rankGoal.observation&&report.currentPoints!=null?Math.max(0,report.rankGoal.observation.cutoffPoints-report.currentPoints):null,probabilityOfTarget:null};
  report.historicalEvidence=await currentPersonalEvidence(entry.id).catch(()=>null);
  try{
    const evidence=JSON.parse(await readFile('data/fpl-managers/public-strategy-evidence.json','utf8'));
    if(evidence.season===report.season.replace('/','-')&&evidence.gameweek===report.horizon[0]&&Array.isArray(evidence.observations)){
      report.publicStrategy={gameweek:evidence.gameweek,checkedDate:evidence.checkedDate,observations:evidence.observations.filter((o:{publishedDate:string;url:string;source:string;summary:string;type:string})=>Date.parse(o.publishedDate)<=Date.now()&&typeof o.url==='string'&&o.url.startsWith('https://')).slice(0,10)};
    }
  }catch{/* No current evidence; live recommendations remain based on verified model inputs. */}
  try{
    const stats=JSON.parse(await readFile('data/fpl-managers/capture-status.json','utf8'));
    if(stats.season===report.season.replace('/','-')&&stats.gameweek<=report.currentGameweek&&stats.captured>0)report.managerTracking=stats;
  }catch{/* Missing tracker evidence means not available. */}

  report.referenceChecks=await checkPersonalReferences(snapshot,report.averageComparison.throughGw??0);
  report.miniLeagues = leagues;
  if (Array.isArray(history?.current)) report.history=history.current.filter(h=>h.event<=entry.currentEvent).map(h=>({
    gw:h.event,points:h.points,hitCost:h.event_transfers_cost,overallRank:h.overall_rank,
  }));
  const deadline = Date.parse(report.weeks[0].deadline ?? '');
  if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new Error('The opening deadline passed during planning. Refresh and rerun.');
  const archiveRoot = process.env.VORTEX_RECOMMENDATION_ARCHIVE ?? join(output,'accountability');
  {
    await writeImmutableArchive(join(archiveRoot,'inputs',report.provenance!.snapshotId+'.json.gz'),snapshot);
    await writeImmutableArchive(join(archiveRoot,'inputs',report.provenance!.forecastInputs.minutesHistorySha256+'-v2-minutes.json.gz'),{season:report.season,openingGw:report.horizon[0],rows:[...v2History]});
    const filename = report.computedAt.replaceAll(':','-')+'-'+report.provenance!.snapshotId.slice(0,12)+'.json.gz';
    const saved = await writeImmutableArchive(join(archiveRoot,report.season.replace('/','-'),'entry-'+id,'gw'+report.horizon[0],filename), report);
    if (!saved) throw new Error('Immutable recommendation already exists at the generated archive path.');
  }
  await mkdir(output,{recursive:true});
  await writeFile(join(output,'plan.json'),JSON.stringify(report,null,2)+'\n');
  await writeFile(join(output,'caption.txt'),renderMyTeamSocialCaption(report));
  const markdown=renderText(report);
  await writeFile(join(output,'plan.md'),markdown);
  await writeDecisionLog(join(output,'decision-log.csv'),report);
  await writeFile(join(output,'player-projections.json'),JSON.stringify({season:report.season,snapshotAt:report.snapshotAt,modelVersion:report.provenance?.modelVersion,horizon:report.horizon,rows:report.playerProjectionUniverse},null,2)+'\n');
  const meta = {entryId:report.entryId,season:report.season,currentGameweek:report.currentGameweek,horizon:report.horizon,
    computedAt:report.computedAt,snapshotAt:report.snapshotAt,provenance:report.provenance,assumptions:report.assumptions,warnings:report.warnings};
  const detailFiles = {
    'rank-context':{rankGoal:report.rankGoal,cohort:report.cohort??null,averages:report.averageComparison,teamNews:report.teamNews,opening:report.openingTransferDecision??null,pairedRisk:report.openingTransferRisk??null},
    'data-source-audit':await auditPlanSources(snapshot,report),
    'settled-reference-checks':report.referenceChecks,
    'transfer-alternatives':{opening:report.openingAlternatives.filter(o=>o.feasible!==false),noChip:report.noChipTransferAlternative,holdXPts:report.noTransferNoChipXPts},
    'captaincy-alternatives':report.weeks.map(w=>({gw:w.gw,...w.captaincy})),
    'chip-strategy':{inventory:report.openingState.chipsUsed,options:report.chipOptions,timing:report.chipTiming,schedule:report.chipSchedule},
    'mini-league-analysis':report.miniLeagues,
    'accountability-log':{openingState:report.openingState,completedTransfers:report.completedTransfers,hold:report.weeks.map(w=>({gw:w.gw,lineup:w.fixedHoldLineup,xPts:w.fixedHoldXPts})),
      recommendation:report.weeks.map(w=>({gw:w.gw,captain:w.captain.id,vice:w.vice.id,netXPts:w.xPts})),settlement:'pending'},
  };
  for (const [name,data] of Object.entries(detailFiles)) await writeFile(join(output,name+'.json'),JSON.stringify({...meta,data},null,2)+'\n');
  process.stdout.write(markdown);
}
if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(err=>{if (err instanceof AggregateError) console.error(err.message, ...err.errors.map((e: unknown) => e instanceof Error ? e.message : String(e))); else console.error(err instanceof Error ? err.message : String(err));process.exitCode=1;});
