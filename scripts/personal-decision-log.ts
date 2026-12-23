import { readFile, writeFile } from 'node:fs/promises';
import type { Report } from './export-my-team-plan';
const fields=['record_id','gw','deadline','recorded_at','free_transfers','rank_before','bank_tenths','decision','moves','predicted_dv','hit_cost','net_ev','p_win_vs_roll','reason','info_used','confidence','actual_in_pts','actual_out_pts','realized_dv','counterfactual_roll_pts','result','captain','captain_pts','best_captain_pts','regret','rank_after','arrow','lesson'];
const quote=(x:unknown)=>'"'+String(x??'').replaceAll('"','""')+'"';
/** Append a timestamped predeadline recommendation; never overwrite historic forecasts. */
export async function writeDecisionLog(path:string,report:Report){
 const w=report.weeks[0],advisor=report.personalAdvisor;
 if(!w||!w.deadline||Date.parse(report.computedAt)>=Date.parse(w.deadline))throw Error('No valid pre-deadline decision.');
 const chosen=advisor?.candidates?.find(c=>c.label===advisor.recommended);
 const decision=w.chip?'chip':w.hitCost?'hit':w.transfers.length?'transfer':'roll';
 const id=report.season+'-'+report.entryId+'-'+w.gw+'-'+report.computedAt;
 const vals=[id,w.gw,w.deadline,report.computedAt,report.openingState.freeTransfers,report.currentRank,report.openingState.bankTenths,decision,w.transfers.map(t=>t.out.name+' → '+t.incoming.name).join('; '),chosen?.gross??'',w.hitCost,chosen?.netEV??(decision==='roll'?0:''),chosen?.probWin??'',advisor?.recommended??decision,'Official FPL public squad; verified data snapshot; local model; forecast not calibrated','','','','','','',w.captain.name,'','','','','',''];
 const line=vals.map(quote).join(',');
 let old=await readFile(path,'utf8').catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return '';throw e});
 if(old.includes(quote(id)+','))return;
 if(!old)old=fields.map(quote).join(',')+'\n';
 if(!old.startsWith(fields.map(quote).join(',')))throw Error('Decision log schema mismatch; preserve old data.');
 await writeFile(path,old.trimEnd()+'\n'+line+'\n',{mode:0o600});
}

type Settlement = {gw:number;observedAt:string;realisedAdviceNet:number;realisedFixedHold:number;realisedV2Roll?:number|null;realisedCaptainExtra:number;captainRegretAmongAdvisedXI:number;managerOverallRank:number|null;playerOutcomes:{id:number;points:number}[]};
export async function appendDecisionSettlement(path:string,report:Report,settled:Settlement){
 const week=report.weeks[0];if(!week||settled.gw!==week.gw)return;
 const id=report.season+'-'+report.entryId+'-'+week.gw+'-'+report.computedAt;
 const points=new Map(settled.playerOutcomes.map(x=>[x.id,x.points]));
 const incoming=week.transfers.map(t=>points.get(t.incoming.id)),outgoing=week.transfers.map(t=>points.get(t.out.id));
 const inPts=incoming.every(x=>x!=null)?incoming.reduce<number>((n,p)=>n+(p??0),0):null;
 const outPts=outgoing.every(x=>x!=null)?outgoing.reduce<number>((n,p)=>n+(p??0),0):null;
 const roll=settled.realisedV2Roll??settled.realisedFixedHold;
 const delta=settled.realisedAdviceNet-roll;
 const arrow=settled.managerOverallRank==null||report.currentRank==null?'':settled.managerOverallRank<report.currentRank?'green':settled.managerOverallRank>report.currentRank?'red':'unchanged';
 const columns=['record_id','gw','settled_at','in_player_pts','out_player_pts','player_points_difference','advised_net_pts','counterfactual_pts','realized_gain','result','captain_extra_pts','captain_regret','rank_after','arrow','lesson'];
 const vals=[id,week.gw,settled.observedAt,inPts,outPts,inPts==null||outPts==null?'':inPts-outPts,settled.realisedAdviceNet,roll,delta,delta>0?'win':delta<0?'loss':'tie',settled.realisedCaptainExtra,settled.captainRegretAmongAdvisedXI,settled.managerOverallRank,arrow,''];
 const header=columns.map(quote).join(',');
 let old=await readFile(path,'utf8').catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return '';throw e});
 if(old.includes(quote(id)+','))return;
 if(!old)old=header+'\n';
 if(!old.startsWith(header))throw Error('Settlement log schema mismatch.');
 await writeFile(path,old.trimEnd()+'\n'+vals.map(quote).join(',')+'\n',{mode:0o600});
}
