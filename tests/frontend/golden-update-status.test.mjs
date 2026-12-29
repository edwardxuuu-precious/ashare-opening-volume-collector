import test from 'node:test';import assert from 'node:assert/strict';
import {expectedGoldenDay,goldenState,chinaTime,parseGoldenStatus,goldenPresentation} from '../../src/lib/golden-update-status.ts';
const now=new Date('2026-10-21T08:00:00Z');
test('Shanghai close and exchange holidays across the year boundary',()=>{
  assert.equal(expectedGoldenDay(now),'2026-10-21');
  assert.equal(expectedGoldenDay(new Date('2026-10-21T06:00:00Z')),'2026-10-20');
  assert.equal(expectedGoldenDay(new Date('2026-10-03T08:00:00Z')),'2026-09-30');
  assert.equal(expectedGoldenDay(new Date('2027-01-01T08:00:00Z')),'2026-12-31');
  assert.equal(expectedGoldenDay(new Date('2027-01-04T07:44:59Z')),'2026-12-31');
  assert.equal(expectedGoldenDay(new Date('2027-01-04T07:45:00Z')),'2027-01-04');
  assert.equal(expectedGoldenDay(new Date('2027-02-14T08:00:00Z')),'2027-02-04');
  assert.equal(expectedGoldenDay(new Date('2028-01-01T00:00:00Z')),null);
});
test('yesterday success is waiting today; expired running is interrupted',()=>{assert.match(goldenState({state:'COMPLETE',ready:20,target_date:'2026-10-20'},'2026-10-20',now).label,/等待/);assert.match(goldenState({state:'RUNNING',target_date:'2026-10-21',processed:3,lease_expires_at:'2026-10-21T07:00:00Z'},'2026-10-20',now).label,/中断/);assert.equal(goldenState({state:'COMPLETE',target_date:'2026-10-21',ready:20},'2026-10-21',now).label,'已完成 20/20');});
test('partial data stays partial and time labels are explicitly Shanghai',()=>{assert.equal(goldenState({state:'PARTIAL',target_date:'2026-10-21',ready:19},'2026-10-21',now).label,'部分更新 19/20');assert.match(chinaTime('2026-10-21T08:00:00Z'),/16:00:00/);assert.throws(()=>parseGoldenStatus({schema:'stock.golden.update.v1',state:'COMPLETE',total:20,processed:20,ready:21}));});

test('new manifest outranks stale status and ID mismatch alone is not new data',()=>{const latest={as_of:'2026-10-21',dataset_id:'new',generated_at:'2026-10-21T07:50:00Z',rows:Array.from({length:20},()=>({freshness:'CURRENT',error:null}))};const old={state:'FAILED',target_date:'2026-10-20',data_as_of:'2026-10-20',dataset_id:'old',data_generated_at:'2026-10-20T08:00:00Z'};const p=goldenPresentation(old,latest,now);assert.equal(p.date,'2026-10-21');assert.equal(p.newData,false);assert.equal(p.status,null);assert.equal(p.state.label,'已发布 20/20');const running={...old,state:'RUNNING',target_date:'2026-10-21',processed:19,lease_expires_at:'2026-10-21T08:15:00Z'};assert.equal(goldenPresentation(running,latest,now).date,'2026-10-21');assert.equal(goldenPresentation(running,latest,now).newData,false);});
