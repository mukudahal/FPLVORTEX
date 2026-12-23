/** Retrospective decision replay. Never emits or backdates a recommendation archive. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchFplJson } from '../server/http';
import { PERSONAL_V2 } from '../src/lib/repoModel/decisionPolicy';
import { gunzipSync } from 'node:zlib';
import { evaluateForecastArchive } from './evaluate-forecast-archive';
import { reconcilePublicFinances } from './verify-personal-state';
import { enrichPlayers, toRepoElement } from '../src/lib/analytics';
import { toRepoFixtures, toRepoTeams } from '../src/lib/fixtures';
import { positionToType, solveLineupTS } from '../src/lib/repoModel/fplReviewSimulator';
import { runPlannerSimulation } from '../src/lib/repoModel/compassPlanner';
import { scoreLineup } from '../src/lib/repoModel/monteCarlo';
import { productionModelVersion } from '../server/forecastArchive';
import type { Snapshot } from '../src/lib/types';

export type EvidenceReader = <T>(file:string)=>Promise<T>;
export async function replayPersonalDecisions(root:string,version:string,entryText:string,read:EvidenceReader,guarded=false) {
if (!/^\d+$/.test(entryText)) throw new Error('Invalid entry ID.');
type FinanceArgs=Parameters<typeof reconcilePublicFinances>;
const profile=await read<{id:number;started_event:number}>('entry-profile');
if (profile.id!==Number(entryText) || version!==await productionModelVersion()) throw new Error('Unmatched manager or model version.');
const history=await read<FinanceArgs[4]>('entry-history');
const transfers=await read<FinanceArgs[5]>('entry-transfers');
const initial=await read<FinanceArgs[2]>('entry-gw'+profile.started_event);
const weeks=(await evaluateForecastArchive(root,version)).selected;
const dates=[];
for (const w of weeks) {
 try {
  const f=JSON.parse(gunzipSync(await readFile(w.file)).toString()) as {snapshot:Snapshot; predictions:{playerId:number;gameweeks:{gw:number;points:number|null}[]}[]};
  const snapshot=f.snapshot,prior=snapshot.meta.currentEventId;
  if (w.gw!==prior+1 || prior<profile.started_event) continue;
  const picks=await read<FinanceArgs[2]>('entry-gw'+prior);
  if (picks.active_chip==='freehit') {dates.push({gw:w.gw,reason:'Previous public squad temporary. Permanent opening state unknown.'});continue;}
  const preHistory={current:history.current.filter(g=>g.event<=prior),chips:history.chips?.filter(c=>c.event<=prior)};
  const ledger=transfers.filter(t=>t.event<=prior && Date.parse(t.time)<Date.parse(w.computedAt));
  // All features below come from the pre-deadline snapshot and earlier public deadlines.
  const state=reconcilePublicFinances(snapshot,profile.started_event,picks,initial,preHistory,ledger);
  const squad=picks.picks.map(p=>p.element),players=enrichPlayers(snapshot,'balanced');
  const nodes=new Map(players.map(p=>[p.id,{id:p.id,type:positionToType(p.position),name:p.name,team:p.teamId,cost:p.cost}]));
  const result=runPlannerSimulation({players,currentSquadIds:squad,bankTenths:state.bank,freeTransfersNow:state.freeTransfers,
    sellingPrices:state.prices,chipsUsed:state.chipsUsed,chipHistoryKnown:!!state.chipsUsed,localForecastsOnly:true,maxNormalMoves:3,draws:100,
    nextGw:w.gw,horizon:5,horizonOnly:true,...(guarded?{personalV2:PERSONAL_V2,decay:.9,draws:10000,automaticChipThroughGw:w.gw<=19?19:38}:{}),repoTeams:toRepoTeams(snapshot.teams),repoFixtures:toRepoFixtures(snapshot.fixtures),
    repoElements:snapshot.players.map(toRepoElement),forecastAsOf:w.computedAt,completedEvents:snapshot.gameweeks.filter(g=>g.finished).length});
  const mean=result.forecastByGw[w.gw];
  for(const p of f.predictions){
    const original=p.gameweeks.find(g=>g.gw===w.gw)?.points;
    if(original!=null && Math.abs(original-mean[p.playerId])>.011) throw new Error('Frozen primary means do not reconcile.');
  }
  const hold=solveLineupTS(squad,nodes,mean);
  const officialMean=Object.fromEntries(snapshot.players.map(p=>[p.id,p.epNext]));
  const official=solveLineupTS(squad,nodes,officialMean);
  const advice=result.strategy.weeks[0],noChip=result.transferWeeks[0];
  const finished=await read<{elements:{id:number;stats:{total_points:number;played:boolean}}[]}>(w.season.replace('/','-')+'-gw'+w.gw);
  const scores=new Map(finished.elements.map(p=>[p.id,p.stats]));
  const facts={pts:(id:number)=>scores.get(id)!.total_points,played:(id:number)=>scores.get(id)!.played,position:(id:number)=>nodes.get(id)!.type};
  for(const id of new Set([...squad,...noChip.squad,...advice.squad])){
    const s=scores.get(id);if(!s||typeof s.played!=='boolean'||!Number.isInteger(s.total_points))throw new Error('Incomplete realised outcome.');
  }
  const capScore=(l:typeof hold)=>facts.played(l.captainId)?facts.pts(l.captainId):facts.played(l.viceId)?facts.pts(l.viceId):0;
  const held=scoreLineup(hold,facts),actual=scoreLineup(advice.lineup,facts,advice.chip)-advice.hitCost;
  const actualNoChip=scoreLineup(noChip.lineup,facts)-noChip.hitCost;
  dates.push({season:w.season,gw:w.gw,inputId:w.inputId,forecastInputAt:w.computedAt,priorPublicPicksGw:prior,
    squad,bank:state.bank,freeTransfers:state.freeTransfers,
    captainOnFixedSquad:{vortex:hold.captainId,vortexRealised:capScore(hold),officialBaseline:official.captainId,officialRealised:capScore(official),
      exPostBestPlayedHolding:Math.max(...squad.filter(facts.played).map(facts.pts))},
    selectedChip:advice.chip??null,transfers:advice.moves,hit:advice.hitCost,expectedNet:advice.netXPts,
    realisedJointAdvice:actual,realisedHold:held,realisedNoChipTransfer:actualNoChip,transferVsHold:actualNoChip-held,jointVsHold:actual-held,
    sameXIScoringChipEffect:advice.chip==='bb'||advice.chip==='tc'?actual-(scoreLineup(advice.lineup,facts)-advice.hitCost):null});
 }catch(error){dates.push({gw:w.gw,reason:error instanceof Error?error.message:'Unavailable evidence'});}
}
return {entryId:profile.id,modelVersion:version,computedAt:new Date().toISOString(),dates,
  limitations:['Policies were reconstructed after the events. These are counterfactuals on the previous published squad, never records of advice the manager received.',
    'Outcome and public manager history were downloaded later and may include official corrections. Each week starts from the real preceding deadline and is evaluated independently; do not compound these into a five-week path.',
    'Chip effects require eligible played chips. A horizon-clipped five-week decision replay need not match a longer chip expiry search. Effective ownership, future rival decisions and rank effects are not identified.']};
}


export function summarizeDecisionReplay(dates: readonly {jointVsHold?:number;transferVsHold?:number}[], key:'jointVsHold'|'transferVsHold') {
  const gains=dates.flatMap(row=>typeof row[key]==='number'&&Number.isFinite(row[key])?[row[key]!]:[]);
  const wins=gains.filter(g=>g>0).length,ties=gains.filter(g=>g===0).length,losses=gains.filter(g=>g<0).length;
  return {sampleSize:gains.length,wins,ties,losses,winRate:gains.length?wins/gains.length:null,netPoints:gains.reduce((a,b)=>a+b,0)};
}
export async function currentPersonalEvidence(entry:number,root='data/forecast-archive') {
  const version=await productionModelVersion(),forecast=await evaluateForecastArchive(root,version);
  const cached=new Map<string,Promise<unknown>>();
  const read:EvidenceReader=async <T>(file:string)=>{
    const endpoint=file==='entry-profile'?'/entry/'+entry+'/':file==='entry-history'?'/entry/'+entry+'/history/':file==='entry-transfers'?'/entry/'+entry+'/transfers/':
      /^entry-gw\d+$/.test(file)?'/entry/'+entry+'/event/'+file.slice(8)+'/picks/':
      /^2026-27-gw\d+$/.test(file)?'/event/'+file.slice(10)+'/live/':null;
    if(!endpoint)throw new Error('Unsupported evidence path');
    if(!cached.has(endpoint))cached.set(endpoint,fetchFplJson(endpoint,{timeoutMs:10000,retries:0}));
    return await cached.get(endpoint) as T;
  };
  const baseline=await replayPersonalDecisions(root,version,String(entry),read,false);
  const guarded=await replayPersonalDecisions(root,version,String(entry),read,true);
  return {modelVersion:version,forecast:{gameweeks:forecast.selected.map(w=>w.gw),vortex:forecast.expectedPoints.vortex,official:forecast.expectedPoints.officialEpNext,verdict:forecast.expectedPoints.paired.verdict},baseline:{joint:summarizeDecisionReplay(baseline.dates,'jointVsHold'),transferOnly:summarizeDecisionReplay(baseline.dates,'transferVsHold'),dates:baseline.dates},guarded:{joint:summarizeDecisionReplay(guarded.dates,'jointVsHold'),dates:guarded.dates},limitations:[...baseline.limitations,'V2 replay is retrospective; no five-GW P(win) calibration is asserted.']};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [root,version,dir,entryText]=process.argv.slice(2);
 if(!root||!version||!dir||!entryText)throw new Error('Supply archive, model version, public outcome directory and entry ID.');
 const read:EvidenceReader=async <T>(file:string)=>JSON.parse(await readFile(join(dir,file+'.json'),'utf8')) as T;
 console.log(JSON.stringify(await replayPersonalDecisions(root,version,entryText,read),null,2));
}
