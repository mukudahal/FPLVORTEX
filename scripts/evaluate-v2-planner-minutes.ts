import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { evaluateForecastArchive,summarizeForecastErrors,probabilityScores } from './evaluate-forecast-archive';
import { computePlayerXPts,computePositionPriors } from '../src/lib/repoModel/xpts';
import { toRepoElement } from '../src/lib/analytics';
import { toRepoFixtures,toRepoTeams } from '../src/lib/fixtures';
import { estimateMinutesDistribution } from '../src/lib/repoModel/minutes';
import { v2MinutesDistribution,applyV2Minutes } from '../src/lib/repoModel/v2Minutes';
import { loadV2MinutesHistory,type LiveMinutesPayload } from './v2-planner-history';
import type { Snapshot } from '../src/lib/types';
const dir=process.argv[2]??'/tmp/vortex-live-history';
const oldVersion='typescript-mechanistic-bd2dab8069fff49a';
const selected=(await evaluateForecastArchive('data/forecast-archive',oldVersion)).selected;
type Score={prediction:number;actual:number};
const base:Score[]=[],candidate:Score[]=[],baseStart:Score[]=[],candidateStart:Score[]=[],base60:Score[]=[],candidate60:Score[]=[],baseMins:Score[]=[],candidateMins:Score[]=[],startersOld:Score[]=[],startersNew:Score[]=[];
const weeks=[];
for(const week of selected){
 if(week.gw<12)continue;
 const f=JSON.parse(gunzipSync(await readFile(week.file)).toString()) as {snapshot:Snapshot;predictions:{playerId:number;gameweeks:{gw:number;points:number|null}[]}[]};
 const o=JSON.parse(gunzipSync(await readFile(week.file.replace(/\.json\.gz$/,'.outcome.json.gz'))).toString()) as {outcomes:{playerId:number;points:number;starts:number;minutes:number}[]};
 const s=f.snapshot,history=await loadV2MinutesHistory(s,week.gw,async gw=>JSON.parse(await readFile(dir+'/gw'+gw+'.json','utf8')) as LiveMinutesPayload);
 const elements=s.players.map(toRepoElement),teams=new Map(toRepoTeams(s.teams).map(t=>[t.id,t])),fixtures=toRepoFixtures(s.fixtures),priors=computePositionPriors(elements),completed=s.gameweeks.filter(g=>g.finished).length;
 const actual=new Map(o.outcomes.map(p=>[p.playerId,p]));
 const frozen=new Map(f.predictions.map(p=>[p.playerId,p.gameweeks.find(a=>a.gw===week.gw)?.points]));
 const startN=base.length;
 for(const p of elements){
  const y=actual.get(p.id),b=frozen.get(p.id);if(!y||b==null)continue;
  const fx=fixtures.filter(q=>q.event===week.gw&&(q.team_a===p.team||q.team_h===p.team));if(fx.length!==1||y.minutes>90||y.starts>1)continue;
  const old=estimateMinutesDistribution(p,completed),m=v2MinutesDistribution(p,history.get(p.id),week.gw,completed,0);
  const newPts=applyV2Minutes(computePlayerXPts(p,week.gw,fixtures,teams,completed,0,priors),m).xPts;
  base.push({prediction:b,actual:y.points});candidate.push({prediction:newPts,actual:y.points});
  baseStart.push({prediction:old.pStart,actual:Number(y.starts===1)});candidateStart.push({prediction:m.pStart,actual:Number(y.starts===1)});
  base60.push({prediction:old.p60,actual:Number(y.minutes>=60)});candidate60.push({prediction:m.p60,actual:Number(y.minutes>=60)});
  baseMins.push({prediction:old.expectedMinutes,actual:y.minutes});candidateMins.push({prediction:m.expectedMinutes,actual:y.minutes});
  if(old.pStart>=.7){startersOld.push({prediction:b,actual:y.points});startersNew.push({prediction:newPts,actual:y.points});}
 }
 weeks.push({gw:week.gw,rows:base.length-startN});
}
const short=(a:Score[])=>{const m=summarizeForecastErrors(a,1);return m&&{n:m.n,rmse:m.rmse,mae:m.mae,spearman:m.spearman}};
console.log(JSON.stringify({weeks,base:short(base),candidate:short(candidate),likelyStarters:{base:short(startersOld),candidate:short(startersNew)},minutes:{base:short(baseMins),candidate:short(candidateMins)},brierStart:{base:probabilityScores(baseStart)?.brier,candidate:probabilityScores(candidateStart)?.brier},brier60:{base:probabilityScores(base60)?.brier,candidate:probabilityScores(candidate60)?.brier}},null,2));
