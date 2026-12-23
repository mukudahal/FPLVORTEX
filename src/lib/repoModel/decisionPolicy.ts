/** Personal VORTEX V2 policy. Prices remain in budget, never added to points in £m. */
export interface DecisionPolicy {
  freeMargin:number; hitMargin:number; freeWin:number; hitWin:number;
  stackPenalty:number; variancePenalty:number; ftPrior:number;
}
export const PERSONAL_V2:DecisionPolicy={freeMargin:.75,hitMargin:1.5,freeWin:.55,hitWin:.60,stackPenalty:1,variancePenalty:.01,ftPrior:2};
export function extraBankedFt(currentFt:number,moves:number,max=5){
  const roll=Math.min(max,currentFt+1),move=Math.min(max,Math.max(0,currentFt-moves)+1);
  return Math.max(0,roll-move);
}
export function valueBankedFt(currentFt:number,moves:number,estimatedMarginal:number,prior=2){
  // Compute the foregone next-deadline bank, capped at five, with diminishing value.
  const lost=extraBankedFt(currentFt,moves),roll=Math.min(5,currentFt+1);
  let total=0;
  for(let i=0;i<lost;i++){
    const marginal=estimatedMarginal>0?estimatedMarginal:prior/Math.sqrt(Math.max(1,roll-i-1));
    total+=marginal;
  }
  return total;
}
export function decisionValue(input:{gross:number;hit:number;ftCost:number;addedDefensivePairs:number;variance:number;probWin:number;continuationGain:number},p=PERSONAL_V2){
  const stackCost=p.stackPenalty*Math.max(0,input.addedDefensivePairs);
  const varianceCost=p.variancePenalty*Math.max(0,input.variance);
  const net=input.gross-input.hit-input.ftCost-stackCost-varianceCost;
  const margin=input.hit>0?p.hitMargin:p.freeMargin,requiredWin=input.hit>0?p.hitWin:p.freeWin;
  return {net,margin,requiredWin,stackCost,varianceCost,
    eligible:Number.isFinite(net)&&net>margin&&input.probWin>=requiredWin&&input.continuationGain>0};
}
