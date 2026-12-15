// Local synthetic benchmark. No owner history, providers, credentials or network.
import { makeApp, tempDir } from '../test/helpers.ts';
import { continuityForTurn } from '../src/session-continuity.ts';
import { performance } from 'node:perf_hooks';

const temp = tempDir();
const app = makeApp(temp.dir, { now: new Date() });
try {
  const store = app.store;
  const current = store.createConversation();
  const service = continuityForTurn(app, current.id)!;
  const ids: string[] = [];
  for (const size of [1, 300, 3000]) {
    store.db.exec('BEGIN');
    while (ids.length < size) {
      const c = store.createConversation();
      ids.push(c.id);
      store.addMessage(c.id, 'user', 'Synthetic history');
    }
    store.db.exec('COMMIT');
    for (const [op, fn] of Object.entries({ list: () => service.list(), validate: () => service.assertCurrent(), read: () => service.read(ids[0]) })) {
      const run = () => {
        const start = performance.now();
        fn();
        return Number((performance.now() - start).toFixed(3));
      };
      const first = run();
      const warm = Array.from({ length: 20 }, run).sort((a, b) => a - b);
      console.log(JSON.stringify({ size, op, first, p50: warm[9], p95: warm[18] }));
    }
  }
} finally { app.store.close(); temp.cleanup(); }
