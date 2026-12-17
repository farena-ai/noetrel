import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as api from '../src/preservation/automation.ts';
import { digest } from '../src/preservation/vault.ts';
test('legacy route needs an explicit local bot pairing and cannot steal another agent’s job', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const job = {
    id: 'notify',
    owner: 42,
    source: digest('job'),
    kind: 'telegram' as const,
    due: 100,
    text: 'Reviewed notice',
    suspended: true,
  };
  for (const agent of ['orchid', 'topaz', 'copper']) api.schedule(db, agent, job);
  const pin = { id: job.id, owner: 42, source: job.source, account: '987', due: 100 };
  assert.throws(() => api.pinPortable(db, 'orchid', { ...pin, owner: 43 }));
  assert.throws(() => api.pinPortable(db, 'orchid', { ...pin, source: digest('other') }));
  api.pinPortable(db, 'orchid', pin);
  assert.throws(() => api.pinPortable(db, 'orchid', pin));
  const sent: string[] = [];
  for (const agent of ['orchid', 'topaz', 'copper'])
    await api.runDue(
      {
        agent,
        db,
        sender: '987',
        owner: 42,
        send: async () => {
          sent.push(agent);
        },
      },
      100,
    );
  assert.deepEqual(sent, ['orchid']);
});

test('unpaired reminders suspend without consuming receipts or starving local work during quiet hours', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const agent = 'orchid';
  for (let i = 0; i < 11; i++)
    api.schedule(db, agent, {
      id: 'message' + i,
      kind: 'telegram',
      owner: 42,
      source: digest(String(i)),
      text: 'Reviewed notice',
      due: 100,
    });
  api.schedule(db, agent, { id: 'local', kind: 'task', action: 'probe', source: digest('local'), text: 'Local check', due: 101 });
  await api.runDue({ agent, db, sender: '987', owner: 42, defer: () => true }, 102);
  assert.equal(api.receipts(db, agent).find((x) => x.id === 'local')?.status, 'completed');
  await api.runDue({ agent, db, sender: '987', owner: 42 }, 102);
  assert.equal(api.receipts(db, agent).find((x) => x.id === 'message0')?.status, 'suspended');
  api.pinPortable(db, agent, { id: 'message0', source: digest('0'), account: '987', owner: 42, due: 100 });
  await api.runDue({ agent, db, sender: '987', owner: 42, send: async () => {} }, 103);
  assert.equal(api.receipts(db, agent).find((x) => x.id === 'message0')?.status, 'acknowledged');
});
