import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { AppContext } from '../src/chat.ts';
import { DiscordBridge } from '../src/bridges/discord.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { digest } from '../src/preservation/vault.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import { changeProgram, deliveryHistory, enroll, stopWork, type Program } from '../src/preservation/programs.ts';
import { nativeTick } from '../src/preservation/runtime.ts';
import { Vault } from '../src/vault.ts';
import { tempDir } from './helpers.ts';

const guild = '123456789012345678', recipient = '234567890123456789', account = '345678901234567890';
const agent = 'maple', due = Date.now();
const job = { id: digest('source'), revision: digest('revision'), flags: ['outbound'], destination: 'discord' };
const inv = { agent, fingerprint: digest('inventory'), jobs: [job], files: {} };
const program: Program = {
  id: 'notice', agent, version: 1, action: 'notify', source: job.id, body: 'Approved update',
  route: { channel: 'discord-room', account, guild, recipient }, limit: 1, due, until: due + 3600000,
};
const effect = { kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account, guild, recipient, proof: digest('review') } as const;
const plan = {
  agent, program, inventory: inv.fingerprint, revision: job.revision, reviewedFlags: job.flags,
  inputs: [], writes: [], permissions: ['notify', 'discord-room'], delivery: 'room' as const,
  purpose: 'room notice', fallback: 'hold' as const, effects: [effect],
};

test('room approval pins account, server, channel, contents and agent', () => {
  const compiled = compileWork(inv, plan);
  assert.throws(() => compileWork(inv, { ...plan, delivery: 'owner' }));
  assert.throws(() => compileWork(inv, { ...plan, effects: [] }));
  for (const key of ['guild', 'recipient', 'account', 'channel']) {
    assert.throws(() => compileWork(inv, { ...plan, effects: [{ ...effect, [key]: '999999999999999999' }] }));
  }
  assert.throws(() => compileWork({ ...inv, agent: 'willow' }, plan));
  assert.throws(() => compileWork({ ...inv, jobs: [{ ...job, destination: 'local' }] }, plan));
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(':memory:');
  try {
    const h = { agent, db, dir };
    assert.throws(() => enroll(h, program));
    assert.throws(() => enroll(h, { ...compiled, body: 'Changed' }));
    assert.throws(() => enroll(h, { ...compiled, route: { ...program.route!, recipient: account } }));
    enroll(h, compiled);
  } finally { db.close(); cleanup(); }
});

test('room timer checks the live server and receiver, holds failures, never falls back to DM', async () => {
  const prior = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  try {
    for (const scenario of ['ok','blocked','quiet','wrong-server','wrong-account','wrong-channel','dm','revoked','cancelled','stale','uncertain','wrong-receipt','refused']) {
      const { dir, cleanup } = tempDir();
      const path = join(dir, 'store.db');
      const h = { agent, dir, db: new DatabaseSync(path) };
      const server = { id: guild, channelIds: [scenario === 'wrong-channel' ? account : recipient], skipChannelIds: scenario === 'blocked' ? [recipient] : [] };
      const cfg = { timeZone: 'UTC', proactive: { enabled: true, quietStart: 0, quietEnd: scenario === 'quiet' ? 24 : 0 },
        discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [server] } };
      const store = { db: h.db, bridgeMenu: () => null };
      const app = { companionId: agent, dataDir: dir, store, settings: { get: () => cfg },
        redactor: { redact: (x: string) => x }, vault: new Vault(dir), now: () => new Date(due) } as unknown as AppContext;
      let token = 'fake-offline', reads = 0, attempts = 0, unexpected = 0;
      app.vault.get = () => token;
      const api = 'https://capture.invalid';
      const dc = new DiscordBridge(app, { api, connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }) });
      app.bridges = { discord: dc };
      setNetTransport(async (url, init) => {
        if (String(url) === api + '/users/@me') return Response.json({ id: scenario === 'wrong-account' ? recipient : account, bot: true });
        if (String(url) === api + '/channels/' + recipient && init?.method === 'GET') {
          reads++;
          if (scenario === 'revoked') server.skipChannelIds.push(recipient);
          if (scenario === 'cancelled') assert(stopWork(h, program.id));
          if (scenario === 'stale') token = 'different';
          return Response.json({ id: recipient, type: scenario === 'dm' ? 1 : 0, guild_id: scenario === 'wrong-server' ? account : guild });
        }
        if (String(url) === api + '/channels/' + recipient + '/messages' && init?.method === 'POST') {
          attempts++;
          const data = JSON.parse(String(init.body));
          assert.equal(data.content, program.body);
          assert.deepEqual(data.allowed_mentions.parse, []);
          assert.equal(data.enforce_nonce, true);
          if (scenario === 'refused') return Response.json({}, {status: 403});
          if (scenario === 'uncertain') throw Error('No response');
          return Response.json({ id: '1234', channel_id: scenario === 'wrong-receipt' ? account : recipient });
        }
        unexpected++;
        throw Error('Unexpected transport');
      });
      try {
        await dc.restart();
        assert.equal(dc.workflowAccount(), scenario === 'wrong-account' ? recipient : account);
        assert.equal(dc.workflowRoomAllowed('willow', account, guild, recipient), false);
        enroll(h, compileWork(inv, plan));
        changeProgram(h, program.id, 'resume', due);
        await nativeTick(app, new Date(due));
        h.db.close();
        h.db = new DatabaseSync(path);
        store.db = h.db;
        await nativeTick(app, new Date(due + 1));
        const history = deliveryHistory(h, program.id);
        const started = !['blocked','quiet','wrong-account','wrong-channel'].includes(scenario);
        assert.equal(reads, Number(started), scenario);
        assert.equal(attempts, Number(['ok','uncertain','wrong-receipt','refused'].includes(scenario)), scenario);
        assert.equal(unexpected, 0, scenario);
        assert.deepEqual(history.map(r => r.status), started ? [scenario === 'ok' ? 'acknowledged' : 'uncertain'] : [], scenario);
      } finally { dc.stop(); setNetTransport(); h.db.close(); cleanup(); }
    }
  } finally {
    if (prior === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prior;
  }
});
