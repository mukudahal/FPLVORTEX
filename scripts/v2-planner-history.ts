import type { Snapshot } from '../src/lib/types';
import type { V2MinutesHistory, SettledMinutesRow } from '../src/lib/repoModel/v2Minutes';
import { fetchFplJson } from '../server/http';

export type LiveMinutesPayload = {elements: {id:number;stats:{minutes:number;starts:number}}[]};
/** Do not treat blank or double GW aggregates as individual fixture rows. */
export function settledSingleFixtureWeeks(s:Snapshot, openingGw:number):number[] {
  const clubIds=s.teams.map(t=>t.id);
  return s.gameweeks.filter(g=>g.id<openingGw&&g.finished&&g.dataChecked&&
    clubIds.every(id=>s.fixtures.filter(f=>f.event===g.id&&f.finished&&(f.teamH===id||f.teamA===id)).length===1))
    .map(g=>g.id).sort((a,b)=>a-b);
}
export function collectMinutesHistory(weeks:readonly number[],payloads:readonly LiveMinutesPayload[]):V2MinutesHistory {
  if(weeks.length!==payloads.length)throw Error('Missing settled minutes payload.');
  const history=new Map<number,SettledMinutesRow[]>();
  for(let i=0;i<weeks.length;i++){
    const g=weeks[i],rows=payloads[i].elements;
    if(!Array.isArray(rows)||rows.length<100)throw Error('Invalid official settled player history.');
    const seen=new Set<number>();
    for(const p of rows){
      if(!Number.isSafeInteger(p.id)||p.id<=0||seen.has(p.id))throw Error('Invalid settled player identity.');
      seen.add(p.id);
      const {minutes,starts}=p.stats;
      if(!Number.isInteger(minutes)||minutes<0||minutes>90||![0,1].includes(starts))continue;
      const list=history.get(p.id)??[];list.push({gw:g,minutes,starts});history.set(p.id,list);
    }
  }
  return history;
}
export async function loadV2MinutesHistory(s:Snapshot,openingGw:number,
  load=(gw:number)=>fetchFplJson<LiveMinutesPayload>('/event/'+gw+'/live/',{timeoutMs:12000,retries:2})):Promise<V2MinutesHistory>{
  const weeks=settledSingleFixtureWeeks(s,openingGw);
  if(weeks.length<3)throw Error('Insufficient settled single-fixture history for trained V2 minutes.');
  const payloads:LiveMinutesPayload[]=[];
  // Bounded batches: no per-player requests, no unrelated endpoints.
  for(let i=0;i<weeks.length;i+=3)payloads.push(...await Promise.all(weeks.slice(i,i+3).map(load)));
  return collectMinutesHistory(weeks,payloads);
}
