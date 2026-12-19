import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pin } from '../src/preservation/review710.ts';
import { tempDir } from './helpers.ts';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest as h } from '../src/preservation/vault.ts';
import { laneReview, changeReview, trafficReview } from '../src/preservation/workflow-review.ts';

const now = Date.UTC(2026, 3, 22, 20), day = 86400000;
const scope = { agent: 'orchid', account: h('one'), profile: h('profile'), scope: h('private') };
const lane = { ...scope, lane: h('garden'), audience: h('owner') };
const event = { ...lane, id: h('event'), at: now - 5000, text: 'I enjoy tending the garden on Sunday mornings.', visible: true, control: false, derivative: false };
const snap = { ...lane, observed: now, date: '2026-04-22', zone: 'UTC', events: [event] };

test('day summaries retain the entire selected evidence set and refuse stale or foreign summaries', () => {
  const events = Array.from({length: 310}, (_,i) => ({...event, id:h(String(i)), at:event.at-i}));
  const a = laneReview(lane, {...snap, events}, now);
  assert.equal(a.ids.length, 300);
  assert.equal(a.overflow, 10);
  assert.deepEqual(laneReview(lane, {...snap, events: events.reverse()}, now), a);
  assert.equal(a.publish, false);
  const bounded=events.slice(0,300);
  const saved = {...lane, revision:laneReview(lane,{...snap,events:bounded},now).revision, gist:'A private garden summary', felt:'calm', moments:['Sunday'], unresolved:'', generated:now};
  assert.throws(()=>laneReview(lane,{...snap,events,saved},now));
  assert.equal(laneReview(lane, {...snap, events:bounded, saved},now).summary.gist,saved.gist);
  assert.throws(()=>laneReview(lane, {...snap, events:bounded, saved:{...saved, audience:h('other')}},now));
  assert.throws(()=>laneReview(lane, {...snap, saved},now));
  assert.throws(()=>laneReview(lane, snap, now+900000));
  for (const patch of [{agent:'other'},{profile:h('alt')},{lane:h('alt')},{scope:h('alt')},{account:h('alt')},{audience:h('alt')}])
    assert.throws(()=>laneReview(lane, {...snap, events:[{...event,...patch}]},now));
  assert.throws(()=>laneReview(lane, {...snap, events:[event,event]},now));
  for (const patch of [{control:true},{derivative:true},{visible:false},{at:now-day}])
    assert.equal(laneReview(lane,{...snap, events:[{...event,...patch}]},now).ids.length,0);
  assert.equal(laneReview(lane,{...snap,zone:'Asia/Tokyo'},now).ids.length,0);
});

const quote = 'tending the garden on Sunday mornings';
const evidence = {...event, direct:true, authorVerified:true, sensitive:false, corrected:false};
const change = {...lane, kind:'knowledge' as const, sentence:'Gardening is a Sunday activity.', quote, source:event.id, baseline:h('previous')};
test('change review binds each proposed change and never writes or authorizes a change', () => {
  const run = (e = evidence, c = change) => changeReview(lane, c, [e], now);
  const result = run();
  assert.equal(result.status, 'needs-owner');
  assert.equal(result.apply, false);
  assert.notEqual(result.key,run(evidence,{...change,sentence:'Gardening is enjoyable.'}).key);
  assert.notEqual(result.key,changeReview(lane,{...change,kind:'identity'},[evidence],now).key);
  assert.throws(()=>run({...evidence,agent:'other'}));
  for(const patch of [{direct:false},{authorVerified:false},{visible:false},{sensitive:true},{corrected:true},{at:now-10*day},{text:'No such quote.'}])
    assert.equal(run({...evidence,...patch}).status,'hold');
  assert.equal(run(evidence,{...change,quote:'the garden'}).status,'hold');
  assert.equal(run(evidence,{...change,sentence:evidence.text}).status,'hold');
  assert.equal(run(evidence,{...change,sentence:'First. Second.'}).status,'hold');
});

test('traffic replay reconciles all sources, keeps errors explicit and produces no deliveries', () => {
  const ids = [h('one'),h('two')];
  const feed = {...scope, id:ids[0], ok:true, fetched:3, duplicates:2, stored:1, queued:1};
  const failed = {...scope,id:ids[1],ok:false};
  const item = {...scope,id:h('item'),source:ids[0],queued:true};
  const packet = {...scope, sources:ids, reports:[feed,failed], observations:[item]};
  const r=trafficReview(scope,packet);
  assert.equal(r.status,'partial');
  assert.equal(r.stored,1);
  assert.equal(r.queued,1);
  assert.equal(r.delivery,false);
  assert.deepEqual(r.failed,[ids[1]]);
  assert.equal(trafficReview(scope,{...packet,reports:[feed]}).status,'partial');
  assert.equal(trafficReview(scope,{...packet,sources:[feed.id],reports:[feed]}).status,'complete');
  for(const observations of [[],[item,item],[{...item,agent:'other'}],[{...item,queued:false}],[{...item,source:failed.id}]])
    assert.throws(()=>trafficReview(scope,{...packet,observations}));
  assert.throws(()=>trafficReview(scope,{...packet,reports:[{...feed,duplicates:1}]}));
  assert.throws(()=>trafficReview(scope,{...packet,reports:[feed,feed]}));
});

test('local day drafts bind every selected event to one audience and require cited moments', async () => {
  const { draftDay } = await import('../src/preservation/workflow-review.ts');
  const draft = { gist:'I enjoy tending the garden', felt:'', unresolved:'', moments:[{event:1,text:'Sunday mornings'}] };
  const r = await draftDay(lane,snap,now,async messages=>{
    assert.equal(messages.length,2);
    assert.deepEqual(JSON.parse(messages[1].content),[{event:1,text:event.text}]);
    return JSON.stringify(draft);
  });
  assert.equal(r.publish,false);
  assert.deepEqual(r.citations,[event.id]);
  assert.equal(r.summary.gist,draft.gist);
  const saved = {...lane,revision:r.revision,gist:'An earlier interpretation.',felt:'quiet',unresolved:'?',moments:['Garden'],generated:now};
  const reuse = await draftDay(lane,{...snap,saved},now,async()=>{throw Error('Must not replace a saved summary')});
  assert.equal(reuse.summary.gist,saved.gist);
  assert.equal(reuse.origin,'supplied');
  assert.equal(reuse.publish,false);
  assert.deepEqual(reuse.citations,[]);
  await assert.rejects(draftDay(lane,{...snap,saved,events:[{...event,text:'Edited'}]},now,async()=>'{}'));
  const invented = await draftDay(lane,snap,now,async()=>JSON.stringify({...draft,gist:'This invented a bank account.'}));
  assert.equal(invented.origin,'extract');
  assert.equal(invented.summary.gist,event.text);
  const falseCitation = await draftDay(lane,snap,now,async()=>JSON.stringify({...draft,moments:[{event:1,text:'Mystery visitor'}]}));
  assert.equal(falseCitation.origin,'extract');
  await assert.rejects(draftDay(lane,snap,now,async()=>JSON.stringify({...draft,moments:[{event:2,text:'fake'}]})));
  let sent = false;
  await assert.rejects(draftDay(lane,{...snap,events:[{...event,agent:'other'}]},now,async()=>{sent=true;return '{}'}));
  assert.equal(sent,false);
});

test('offline operations seal results to the pinned profile and refuse foreign evidence', t => {
  const fixture = (agent:string) => {
    const {dir,cleanup}=tempDir();
    t.after(cleanup);
    writeFileSync(join(dir,'companion.json'),JSON.stringify({id:agent}));
    const db = new DatabaseSync(join(dir,'sara.db'));
    const vault=pin({agent,dir,db},scope.profile,true);
    db.close();
    return {dir,vault};
  };
  const {dir,vault}=fixture(lane.agent);
  const other=fixture('violet');
  const input=join(dir,'input.json'),output=join(dir,'packet.json');
  const operation='review-day';
  const run=(agent:string)=>{
    const plan=JSON.stringify({operation,agent:lane.agent,rules:lane,output,
      snapshot:{...snap,observed:Date.now(),events:[{...event,agent}]}});
    writeFileSync(input,plan);
    return spawnSync(process.execPath,['scripts/preserve.ts','program',dir,lane.agent,input,h(plan),'--offline-approved'],{encoding:'utf8'});
  };
  assert.notEqual(run('violet').status,0);
  assert.equal(existsSync(output),false);
  const success=run(lane.agent);
  assert.equal(success.status,0,success.stderr);
  const raw=readFileSync(output,'utf8');
  assert.ok(!raw.includes(event.text) && !success.stdout.includes(event.text));
  const {sealed}=JSON.parse(raw);
  const aad=JSON.stringify(['offline-review-v1',lane.agent,scope.profile,operation,h(readFileSync(input))]);
  assert.equal(JSON.parse(vault.unseal(sealed,aad)).publish,false);
  assert.throws(()=>other.vault.unseal(sealed,aad));
});
