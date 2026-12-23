import assert from 'node:assert/strict';
import {test} from 'node:test';
import {factorFeatures,v2MinutesDistribution,applyV2Minutes} from '../src/lib/repoModel/v2Minutes';
import {estimateMinutesDistribution} from '../src/lib/repoModel/minutes';
import {computePlayerXPts,computePositionPriors} from '../src/lib/repoModel/xpts';
import {toRepoElement} from '../src/lib/analytics';
import {toRepoFixtures,toRepoTeams} from '../src/lib/fixtures';
import {readFileSync} from 'node:fs';
import type {Snapshot} from '../src/lib/types';
const snap=JSON.parse(readFileSync('public/data/fpl-snapshot.json','utf8')) as Snapshot;
const player=toRepoElement(snap.players.find(p=>p.minutes>700&&p.status==='a')!);
const rows=[{gw:1,minutes:90,starts:1},{gw:2,minutes:90,starts:1},{gw:3,minutes:20,starts:0},{gw:4,minutes:0,starts:0},{gw:5,minutes:85,starts:1}];
test('V2 features freeze before deadline and use real recency',()=>{
 const x=factorFeatures(rows,6);assert.ok(x);assert.deepEqual(factorFeatures([...rows,{gw:6,minutes:90,starts:1}],6),x);
 assert.throws(()=>factorFeatures([...rows,rows[0]],6),/duplicate/);
 assert.equal(factorFeatures(rows.slice(0,2),6),null);
});
test('trained probability law changes current forecast, remains coherent and respects flags',()=>{
 const m=v2MinutesDistribution(player,rows,6,5,0);const old=estimateMinutesDistribution(player,5);
 assert.notEqual(m.expectedMinutes,old.expectedMinutes); assert.ok(m.p60<=m.pStart&&m.p60+m.pSub<=1&&m.expectedMinutes>=0&&m.expectedMinutes<=90);
 assert.ok(Math.abs(m.expectedMinutes-m.p60*m.minutes60-m.pSub*m.minutesShort)<1e-9);
 const unavailable=v2MinutesDistribution({...player,status:'s',chance_of_playing_next_round:100},rows,6,5,0);assert.equal(unavailable.expectedMinutes,0);
 const sparse=v2MinutesDistribution(player,[],6,5,0);assert.deepEqual(sparse,old);
});
test('candidate updates analytic components and Monte Carlo minutes, preserves blank zero',()=>{
 const gw=snap.meta.nextEventId,fixtures=toRepoFixtures(snap.fixtures),teams=new Map(toRepoTeams(snap.teams).map(t=>[t.id,t]));
 const base=computePlayerXPts(player,gw,fixtures,teams,16,0,computePositionPriors(snap.players.map(toRepoElement)));
 const law=v2MinutesDistribution(player,rows,gw,16,0);const next=applyV2Minutes(base,law);assert.ok(next.fixtureModels?.length);
 assert.notEqual(next.xPts,base.xPts);assert.ok(next.fixtureModels.every(f=>f.minutes===law));
 const blank=computePlayerXPts(player,gw,[],teams);assert.equal(applyV2Minutes(blank,law).xPts,0);
});
