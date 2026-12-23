/** Read-only walk-forward comparison: no forecast promotion or old-forecast fallback. */
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { evaluateForecastArchive,summarizeForecastErrors } from './evaluate-forecast-archive';
import { productionModelVersion } from '../server/forecastArchive';
import { fetchFplJson } from '../server/http';
import { toRepoElement } from '../src/lib/analytics';
import { toRepoFixtures,toRepoTeams } from '../src/lib/fixtures';
import { computePlayerXPts,computePositionPriors } from '../src/lib/repoModel/xpts';
import { buildStrengths,projectMatch } from '../src/lib/repoModel/dashboardMath';
import { expectedFixturePoints } from '../src/lib/repoModel/playerModel';
import type { Snapshot } from '../src/lib/types';

const root=process.argv[2]??'data/forecast-archive';
const version=await productionModelVersion();
const selected=(await evaluateForecastArchive(root,version)).selected;
const candidate:{prediction:number;actual:number}[]=[],incumbent:{prediction:number;actual:number}[]=[],official:{prediction:number;actual:number}[]=[];
const weeks=[];
for(const w of selected){
 const a=JSON.parse(gunzipSync(await readFile(w.file)).toString()) as {snapshot:Snapshot;predictions:{playerId:number;gameweeks:{gw:number;points:number|null}[]}[]};
 const s=a.snapshot;
 const outcome=await fetchFplJson<{elements:{id:number;stats:{total_points:number}}[]}>('/event/'+w.gw+'/live/');
 const actual=new Map(outcome.elements.map(p=>[p.id,p.stats.total_points]));
 const players=s.players.map(toRepoElement),teams=toRepoTeams(s.teams),fixtures=toRepoFixtures(s.fixtures),priors=computePositionPriors(players);
 const completed=fixtures.filter(f=>f.finished&&f.event!==null&&f.event<w.gw);
 const strengths=buildStrengths(teams,players,completed),teamMap=new Map(teams.map(t=>[t.id,t]));
 const rates=teams.map(t=>({id:t.id,n:completed.filter(f=>f.team_h===t.id||f.team_a===t.id).length,xg:players.filter(p=>p.team===t.id).reduce((n,p)=>n+Number(p.expected_goals),0)}));
 const valid=rates.filter(t=>t.n>0&&Number.isFinite(t.xg));
 const average=valid.reduce((n,t)=>n+t.xg,0)/valid.reduce((n,t)=>n+t.n,0);
 if(!Number.isFinite(average)||average<=0)continue;
 const baseline=new Map(valid.map(t=>[t.id,(t.xg+6*average)/(t.n+6)]));
 const rows=new Map(a.predictions.map(p=>[p.playerId,p.gameweeks.find(g=>g.gw===w.gw)?.points]));
 let count=0;
 for(const p of players){
  const previous=rows.get(p.id),y=actual.get(p.id),ref=Number(p.ep_next),prior=priors[p.element_type];
  if(previous==null||y==null||!Number.isFinite(y)||!Number.isFinite(ref)||!prior)continue;
  const base=computePlayerXPts(p,w.gw,fixtures,teamMap,Math.max(1,s.gameweeks.filter(g=>g.finished).length),0,priors);
  const n=p.minutes/90,goals=(Number(p.expected_goals)+4*prior.xg)/(n+4),assists=(Number(p.expected_assists)+4*prior.xa)/(n+4);
  let value=0, validPlayer=true;
  for(const model of base.fixtureModels??[]){
    const f=fixtures.find(x=>x.id===model.fixtureId),b=baseline.get(p.team);
    const h=f&&strengths.get(f.team_h),away=f&&strengths.get(f.team_a);
    if(!f||!h||!away||!b||!Number.isFinite(goals)||!Number.isFinite(assists)){validPlayer=false;break}
    const projection=projectMatch(h,away),home=p.team===f.team_h;
    const factor=(home?projection.homeXg:projection.awayXg)/b;
    const adjusted={...model,goals90:goals*factor,assists90:assists*factor,conceded90:home?projection.awayXg:projection.homeXg};
    value+=Object.values(expectedFixturePoints(adjusted)).reduce((sum,x)=>sum+x,0);
  }
  if(!validPlayer)continue;
  candidate.push({prediction:Math.round(value*100)/100,actual:y});
  incumbent.push({prediction:previous,actual:y});official.push({prediction:ref,actual:y});count++;
 }
 weeks.push({gw:w.gw,count});
}
console.log(JSON.stringify({weeks,candidate:summarizeForecastErrors(candidate,1),incumbent:summarizeForecastErrors(incumbent,1),official:summarizeForecastErrors(official,1),productionPromotion:false,limitations:['Frozen pre-deadline inputs only; actual scores are read after settlement. Current-team aggregated xG may be biased by historical transfers.','Research candidate not promoted automatically. Five weeks or fewer than 30 decisions cannot establish reliable calibration.']},null,2));
