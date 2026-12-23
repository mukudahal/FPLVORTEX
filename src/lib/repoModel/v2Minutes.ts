import coefficients from './v2MinutesCoefficients.json';
import type { SlimElement, PlayerXPtsBreakdown } from './types';
import { expectedFixturePoints, type FixtureExpectation } from './playerModel';
import { estimateMinutesDistribution, type MinutesDistribution } from './minutes';

export interface SettledMinutesRow { gw: number; minutes: number; starts: number }
export type V2MinutesHistory = ReadonlyMap<number, readonly SettledMinutesRow[]>;
export const V2_MINUTES_MODEL = 'VORTEX v2 FactorMinutes logit/ridge — settled pre-deadline minutes';
const clamp = (x:number, lo:number, hi:number) => Math.min(hi, Math.max(lo, x));
type Clf = typeof coefficients.start;
type Ridge = typeof coefficients.startMinutes;
const logistic = (model:Clf, x:number[]) => 1/(1+Math.exp(-clamp(model.intercept+model.coef.reduce((s,w,i)=>s+w*(x[i]-model.mean[i])/model.scale[i],0),-45,45)));
const ridge = (model:Ridge,x:number[]) => model.intercept+model.coef.reduce((s,w,i)=>s+w*x[i],0);

/** Same decayed features and season-local identity as the supplied Python candidate.
 * Skip multi-fixture observations (not a per-fixture minutes record).
 * Frozen at the opening deadline; a future GW does not add fake matches.
 */
export function factorFeatures(rows: readonly SettledMinutesRow[], openingGw:number): number[] | null {
  let n=0,start=0,app=0,nr=0,sr=0,nm=0,sm=0,ns=0,ss=0, count=0,last=0;
  for(const r of [...rows].sort((a,b)=>a.gw-b.gw)){
    if(!Number.isInteger(r.gw)||r.gw<=last||r.gw<1)throw RangeError('Invalid or duplicate settled minutes row.');
    last=r.gw;
    if(r.gw>=openingGw)continue;
    if(!Number.isInteger(r.minutes)||r.minutes<0||r.minutes>90||![0,1].includes(r.starts))continue;
    n=1+.8*n;start=r.starts+.8*start;app=Number(r.minutes>0)+.8*app;
    nr=1+.4*nr;sr=r.starts+.4*sr;nm=1+.6*nm;sm=r.minutes/90+.6*sm;
    ns=r.starts+.9*ns;ss=Number(r.starts===1&&r.minutes>=60)+.9*ss;count++;
  }
  if(count<3)return null;
  return [(start+.5)/(n+2),(sr+.2)/(nr+1),sm/Math.max(1,nm),(app+.5)/(n+2),(ss+1.7)/(ns+2),0,n];
}

/** Calibrated candidate's three logistic probabilities + two ridge minutes
 * estimates; convert to the existing simulator's mutually exclusive 60+,
 * cameo, and absence law without changing its goal/CS/bonus scoring.
 * Current official injury/suspension status is a hard availability limit.
 */
export function v2MinutesDistribution(el:SlimElement, rows:readonly SettledMinutesRow[]|undefined, openingGw:number, completed:number, offset:number):MinutesDistribution {
  const base=estimateMinutesDistribution(el,completed,offset);
  const x=rows&&factorFeatures(rows,openingGw);
  if(!x)return base;
  const availability=['s','u','n'].includes(el.status)?0:clamp((el.chance_of_playing_next_round??(el.status==='i'?0:el.status==='d'?50:100))/100,0,1);
  const ps=Math.min(logistic(coefficients.start,x),availability);
  const pb=Math.min((1-ps)*logistic(coefficients.sub,x),Math.max(availability-ps,0));
  const p60=ps*logistic(coefficients.sixty,x);
  const pSub=Math.max(0,ps+pb-p60);
  const ms=clamp(ridge(coefficients.startMinutes,x),30,90), mb=clamp(ridge(coefficients.subMinutes,x),1,45);
  const expected=clamp(ps*ms+pb*mb,p60*60+pSub,p60*90+pSub*59);
  // Split the first moment into conditional minutes while retaining exact probabilities.
  let m60=85,short=24;
  if(p60>0&&pSub>0){
    short=clamp((expected-p60*m60)/pSub,1,59);
    m60=clamp((expected-pSub*short)/p60,60,90);
    short=clamp((expected-p60*m60)/pSub,1,59);
  }else if(p60>0)m60=clamp(expected/p60,60,90);
  else if(pSub>0)short=clamp(expected/pSub,1,59);
  return {pStart:ps,p60,pSub,minutes60:m60,minutesShort:short,expectedMinutes:p60*m60+pSub*short,confidence:base.confidence,source:'recency_weighted_minutes'};
}

/** Preserve the incumbent component distributions, but recompute all six-plus
 * scoring terms and total from the candidate minutes, not just replace a mean.
 * This keeps the optimizer and Monte Carlo on the same probability law.
 */
export function applyV2Minutes(bd:PlayerXPtsBreakdown, minutes:MinutesDistribution):PlayerXPtsBreakdown {
  if(!bd.fixtureModels?.length)return bd;
  const fixtureModels=bd.fixtureModels.map(m=>({...m,minutes}));
  const totals:FixtureExpectation={appearancePts:0,goalPts:0,assistPts:0,cleanSheetPts:0,bonusPts:0,defensivePts:0,savePts:0,cardPts:0,otherPts:0};
  for(const model of fixtureModels){const x=expectedFixturePoints(model);for(const key of Object.keys(totals) as (keyof FixtureExpectation)[])totals[key]+=x[key];}
  const round=(n:number)=>Math.round(n*100)/100;
  const rounded=Object.fromEntries(Object.entries(totals).map(([k,v])=>[k,round(v)]));
  const csProb=fixtureModels.reduce((s,m)=>s+(m.position<=3?Math.exp(-m.conceded90*minutes.minutes60/90):0),0)/fixtureModels.length;
  return {...bd,...rounded,p60:minutes.p60,pSub:minutes.pSub,confidence:minutes.confidence,fixtureModels,
    xPts:round(Object.values(totals).reduce((s,n)=>s+n,0)),csProb:Math.round(csProb*1000)/1000};
}
