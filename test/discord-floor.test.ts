import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Floor, revise, receiptNote, duplicate, naturalReply } from '../src/bridges/discord-floor.ts';

test('three companions, ten questions, two learners and a clean stop', () => {
  const agents = [new Floor(), new Floor(), new Floor()];
  for (let q = 1; q <= 10; q++) {
    for (const [i, floor] of agents.entries()) {
      const question = q + '. Which season? A) Spring B) Winter';
      if (i === 0) floor.sent('room', question, q, 'one');
      else assert.equal(floor.decide('room', 'host', question, true, 'open', q), 'peer');
      assert.equal(floor.decide('room', 'one', 'B', false, 'open', q), i ? 'other leader' : 'lead');
      assert.equal(floor.decide('room', 'two', 'Different topic?', false, 'open', q), 'open');
    }
  }
  for (const [i, floor] of agents.entries()) {
    assert.equal(floor.decide('room', 'one', "I'm good folks thanks", false, 'open', 20), i ? 'closed' : 'farewell');
    assert.equal(floor.decide('room', 'host', 'Great session!', true, 'open', 21), 'peer');
    assert.equal(floor.decide('room', 'one', 'everyone, new topic?', false, 'open', 22), 'open');
  }
});

test('a directed conversation belongs to that speaker, expires and can reopen', () => {
  const f = new Floor();
  assert.equal(f.decide('a','1','Lee, can you see it?',false,'other',1),'addressed elsewhere');
  assert.equal(f.decide('a','1','what about now?',false,'open',2),'follow-up elsewhere');
  assert.equal(f.decide('a','2','what about now?',false,'open',2),'open');
  assert.equal(f.decide('b','1','what about now?',false,'open',2),'open');
  assert.equal(f.decide('a','1','what about now?',false,'open',300001),'open');
  assert.equal(f.decide('a','bot','Alex?',true,'self',300002),'direct');
});

test('a receipt survives a model change without turning hearsay into eyesight', () => {
  assert.match(receiptNote('visual'), /earlier/);
  assert.match(receiptNote('file'), /excerpt/);
  assert.equal(receiptNote('other bot said so'), '');
  assert.match(revise("The photo didn't land on my side.", 'visual', false), /earlier/);
  assert.equal(revise('The photo is blurry.', 'visual', false), 'The photo is blurry.');
  assert.equal(revise('I can see it now!', undefined, true).includes('verify'), true);
  assert.equal(revise('I can see it now!', undefined, false), 'I can see it now!');
});

test('remove repeated sendoffs and stage directions without trimming code or novel replies', () => {
  const prior = ['Last one. Take a break now!'];
  assert.equal(naturalReply('(I gasp dramatically) Nice! Take a break now!', prior), 'Nice!');
  assert.equal(naturalReply('Nice! Keep it up!', prior), 'Nice! Keep it up!');
  assert.ok(duplicate('Yes the best answer is C.', 'Yes, the best answer is **C**!'));
  assert.ok(!duplicate('I have a different answer.', 'No, it is D.'));
});

test('an opposing answer is never a duplicate even with the same explanation', () => {
  assert.ok(!duplicate('I think that the answer is A for this particular question', 'I think that the answer is B for this particular question'));
  assert.ok(!duplicate('I agree that we should not call the branch today', 'I agree that we should call the branch today'));
});
