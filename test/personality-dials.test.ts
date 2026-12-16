import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSystemPrompt, loadPersona, validatePersona } from '../src/persona.ts';
import { savePersona } from '../src/studio.ts';
import { TRAITS, band } from '../src/traits.ts';
import { makeApp, tempDir } from './helpers.ts';

test('every dial position survives save and reload and reaches only the intended contexts', t => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-12T12:00:00Z') };
  const app = makeApp(dir, clock);
  t.after(() => { app.store.close(); cleanup(); });
  const base = app.persona;
  for (let value = 0; value <= 10; value++) {
    const traits = Object.fromEntries(TRAITS.map(d => [d.id, value]));
    savePersona(app, validatePersona({ ...base, traits }));
    const sheet = loadPersona(join(dir, 'persona.json'));
    assert.deepEqual(sheet.traits, traits);
    const normal = buildSystemPrompt(sheet, clock);
    if (band(value) !== 2) assert.ok(normal.indexOf('## Active personality settings') > normal.indexOf('## How you talk'));
    const work = buildSystemPrompt(sheet, { ...clock, coding: true });
    const shared = buildSystemPrompt(sheet, { ...clock, partner: true });
    for (const d of TRAITS) {
      const b = band(value);
      const active = b === 2 ? undefined : d.lines[b > 2 ? b - 1 : b];
      for (const line of d.lines) {
        const match = line === active;
        assert.equal(normal.includes(line), match && d.group !== 'Work', 'personal ' + d.id + value);
        assert.equal(work.includes(line), match, 'coding ' + d.id + value);
        assert.equal(shared.includes(line), match && d.group !== 'Together' && d.group !== 'Work', 'room ' + d.id + value);
      }
    }
  }
});

test('low dials suppress only conflicting shipped defaults, including after renaming', t => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-12T12:00:00Z') };
  const app = makeApp(dir, clock);
  t.after(() => { app.store.close(); cleanup(); });
  const sheet = validatePersona({ ...app.persona, name: 'Robin', pronouns: 'they',
    personality: [...app.persona.personality, 'Curious: collects local maps.'],
    traits: { playful: 0, teasing: 0, casual: 0, curiosity: 0, warmth: 0, talkative: 10 } });
  const prompt = buildSystemPrompt(sheet, clock);
  assert.doesNotMatch(prompt, /Curious: asks follow-up|Playful, teasing|Warm and affectionate|Short replies for small talk|natural, casual/);
  assert.match(prompt, /Curious: collects local maps/);
  assert.match(prompt, /You rarely ask questions/);
  assert.match(prompt, /You write formally/);
  assert.match(buildSystemPrompt({ ...sheet, traits: {} }, clock), /Curious: asks follow-up/);
});

test('every dial has eleven distinct instructions relative to the individual persona', t=>{
 const {dir,cleanup}=tempDir();
 const now=new Date('2026-12-01T12:00:00Z');
 const app=makeApp(dir,{now});
 t.after(()=>{app.store.close();cleanup()});
 for(const dial of TRAITS){
 const variants=new Set<string>();
 for(let value=0;value<=10;value++){
 const persona=validatePersona({...app.persona,traits:{[dial.id]:value}});
 const prompt=buildSystemPrompt(persona,{now,coding:dial.group==='Work'});
 variants.add(prompt);
 if(dial.group==='Together')assert.ok(!buildSystemPrompt(persona,{now,partner:true}).includes(dial.label+' '+value+'/10'));
 }
 assert.equal(variants.size,11,dial.id);
 }
});
