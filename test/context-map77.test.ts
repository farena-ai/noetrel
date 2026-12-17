import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectedSources } from '../src/preservation/context-map.ts';
import { digest } from '../src/preservation/vault.ts';
test('foreign parent, cyclic and mismatched session metadata cannot establish a workspace', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'context-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const spec = { installation: 'site', profile: 'unit', agent: 'orchid', zone: 'UTC', database: 'store.db', documents: [] };
  function bind(parent: object) {
    const bytes = JSON.stringify({
      ...spec,
      sessions: [
        { id: 'new', parent_session_id: 'old' },
        { id: 'old', ...parent },
      ],
    });
    writeFileSync(join(root, 'sessions.json'), bytes);
    const hash = digest(bytes);
    return selectedSources(
      root,
      {
        ...spec,
        sources: [{ name: 'sessions.json', kind: 'sessions', hash }],
        bindings: [
          {
            ref: digest('item'),
            revision: digest('v'),
            ownerReviewed: true,
            events: ['e'],
            person: 'a',
            workspace: 'alpha',
            session: 'new',
            source: hash,
          },
        ],
      },
      digest('store'),
    );
  }
  assert.equal(bind({ person_id: 'a', workspace: 'alpha' }).map.sessions.length, 2);
  for (const bad of [
    { parent_session_id: 'new' },
    { parent_session_id: 'missing' },
    { workspace: 'beta' },
    { person_id: 'b' },
    { profile_name: 'another' },
    { agent_id: 'another' },
    { deleted_at: 1 },
  ])
    assert.throws(() => bind(bad));
});
