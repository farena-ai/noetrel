// 6.8.0 Harness intelligence upgrades:
// 1. Mid-turn context guard: pre-emptive token-ratio compaction, structured coding ledger,
//    reactive context-overflow & local-OOM retry with graceful num_ctx step-down.
// 2. Coding-aware structured fold budget & high-fill thrash guard in src/compact.ts.
// 3. Structured shell test/build output condenser with raw log persistence (src/shell-condense.ts).
// 4. Prompt-cache stable static prefix / dynamic suffix split in src/persona.ts.
// 5. Dynamic coding working-set tracker, fast read-only repo lessons, and 2-failure LoopBreaker.
// 6. Intent-aware memory routing (coding vs personal), hybrid FTS5+vector RRF fusion, and
//    containment near-duplicate deduplication in MemoryTidy.
import assert from 'node:assert/strict';
import { statSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { contextFill, runTurn, type ChatEvent } from '../src/chat.ts';
import { CodeMaps } from '../src/codemap/index.ts';
import { codingGrounding, extractRepoLessons, rankedContext } from '../src/coding-context.ts';
import { LoopBreaker, normalizeFailureSignature, WorkingSetTracker } from '../src/coding-run.ts';
import { autoFoldDue } from '../src/compact.ts';
import {
  buildCodingLedger,
  compressMessagesForOverflow,
  isContextOverflowError,
  isLocalOomError,
  shouldPreemptivelyCompact,
  stepDownNumCtx,
} from '../src/context-guard.ts';
import { selectMemories } from '../src/memory.ts';
import { rankMemories } from '../src/memory-rank.ts';
import { MemoryTidy } from '../src/memory-tidy.ts';
import { buildSystemPrompt, splitStaticSystemPrompt } from '../src/persona.ts';
import { retryable } from '../src/providers/retry.ts';
import { ProviderError, type ChatMessage, type ChatRequest, type Provider, type ProviderConfig, type StreamEvent } from '../src/providers/types.ts';
import type { Receipt } from '../src/receipts.ts';
import { defaultShellLogDir, condenseShellOutput, isCondensableCommand } from '../src/shell-condense.ts';
import { workspaceDir } from '../src/tools/workspace.ts';
import { call, makeApp, tempDir, text, type TestApp } from './helpers.ts';

const R = (name: string, args: Record<string, unknown>, output = '', status: Receipt['status'] = 'ok'): Receipt =>
  ({ name, status, args, output }) as Receipt;

// ---------------------------------------------------------------------------
// 1. Context guard, overflow / local-OOM detection & compression
// ---------------------------------------------------------------------------

test('context-guard: overflow & local-OOM classifiers, retryable exclusion, pre-emptive thresholds, and num_ctx step-down', () => {
  assert.equal(isContextOverflowError(new Error('This model maximum context length is 128000 tokens')), true);
  assert.equal(isContextOverflowError(new ProviderError('prompt is too long: 210000 tokens', 400)), true);
  assert.equal(isContextOverflowError(new Error('context_length_exceeded')), true);
  assert.equal(isContextOverflowError(new Error('429 rate limit exceeded')), false);

  assert.equal(isLocalOomError(new ProviderError('llama runner process has terminated: CUDA out of memory', 500)), true);
  assert.equal(isLocalOomError(new Error('ggml_assert: failed to allocate KV cache')), true);
  assert.equal(isLocalOomError(new Error('insufficient VRAM')), true);
  assert.equal(isLocalOomError(new Error('invalid api key')), false);

  // retryingStream must NOT blindly retry overflow / OOM errors without compressing first.
  assert.equal(retryable(new ProviderError('CUDA out of memory', 500)), false);
  assert.equal(retryable(new ProviderError('prompt is too long', 500)), false);
  assert.equal(retryable(new ProviderError('service temporarily unavailable', 503)), true);

  assert.equal(shouldPreemptivelyCompact(undefined, 128_000), 0);
  assert.equal(shouldPreemptivelyCompact(50_000, 128_000), 0);
  assert.equal(shouldPreemptivelyCompact(95_000, 128_000), 1);
  assert.equal(shouldPreemptivelyCompact(110_000, 128_000), 2);

  assert.equal(stepDownNumCtx(32_768), 22_784);
  assert.equal(stepDownNumCtx(12_000), 8_192);
  assert.equal(stepDownNumCtx(8_192), undefined);
  assert.equal(stepDownNumCtx(undefined, 32_768), 22_784);
});

test('context-guard: compressMessagesForOverflow preserves leading system, first user, and assistant/tool pairing while building coding ledger', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are Noetrel.' },
    { role: 'user', content: 'Fix the failing parser test in src/parser.ts' },
  ];
  for (let i = 0; i < 8; i++) {
    const id = `c${i}`;
    messages.push({
      role: 'assistant',
      content: `Step ${i}`,
      toolCalls: [
        {
          id,
          name: i % 2 === 0 ? 'edit_file' : 'shell',
          arguments: i % 2 === 0 ? { path: `src/mod${i}.ts` } : { command: `npm test -- mod${i}` },
        },
      ],
    });
    messages.push({
      role: 'tool',
      toolCallId: id,
      name: i % 2 === 0 ? 'edit_file' : 'shell',
      content: i % 2 === 0
        ? `Edited src/mod${i}.ts.\n` + 'x'.repeat(2_000)
        : `[exit code 1]\nAssertionError: expected ${i} to equal 99\n` + 'y'.repeat(6_000),
    });
  }

  const l1 = compressMessagesForOverflow(messages, { level: 1 });
  assert.ok(l1.savedChars > 0 && l1.compactedTools > 0);
  assert.equal(l1.messages[0]!.role, 'system');
  assert.equal(l1.messages[1]!.content, 'Fix the failing parser test in src/parser.ts');

  const l2 = compressMessagesForOverflow(messages, { level: 2 });
  assert.ok(l2.droppedCount > 0, 'level 2 collapses middle turns into a structured ledger');
  assert.ok(l2.messages.length < messages.length);
  const ledgerMsg = l2.messages[2]!;
  assert.equal(ledgerMsg.role, 'assistant', 'tool-derived summaries cannot speak as the owner');
  assert.match(ledgerMsg.content, /Working state from \d+ earlier steps/);
  assert.match(ledgerMsg.content, /Files modified:.*src\/mod0\.ts/);
  assert.match(ledgerMsg.content, /AssertionError/);

  // Verify every remaining tool message is immediately preceded by an assistant toolCalls or another tool message (no orphaned tools).
  for (let i = 0; i < l2.messages.length; i++) {
    if (l2.messages[i]!.role === 'tool') {
      const prev = l2.messages[i - 1];
      assert.ok(prev && (prev.role === 'tool' || (prev.role === 'assistant' && prev.toolCalls?.length)), `tool at ${i} has matching assistant call`);
    }
  }

  const l3 = compressMessagesForOverflow(messages, { level: 3 });
  assert.ok(l3.savedChars >= l2.savedChars);
  for (const m of l3.messages.slice(1)) {
    if (m.role === 'tool') assert.ok(m.content.length <= 4_200, 'level 3 caps extreme tail tool payloads');
  }

  const ledgerOnly = buildCodingLedger(messages.slice(2, 10));
  assert.match(ledgerOnly, /Commands run:/);
});

test('chat loop: reactive context overflow and local OOM trigger mid-turn compression, num_ctx step-down, and recovery without crashing', async (t) => {
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  app.settings.update({
    providers: [{ id: 'loc', label: 'Local', kind: 'ollama', local: true, baseUrl: 'http://127.0.0.1:11434' }],
    defaultProviderId: 'loc',
    defaultModel: 'qwen3:14b',
    ownerName: 'Frank',
    disclosureAcceptedAt: '2026-12-01T00:00:00Z',
  } as never);
  const conv = app.store.createConversation({ title: 'Long run', mode: 'coding', workspace: 'proj' });
  mkdirSync(workspaceDir(dir, 'proj'), { recursive: true });
  writeFileSync(join(workspaceDir(dir, 'proj'), 'big.txt'), 'line of context '.repeat(600));

  const seenCalls: { chars: number; numCtx?: number; msgs: number }[] = [];
  let attempt = 0;
  app.providerFactory = (config: ProviderConfig): Provider => ({
    config,
    listModels: async () => ['qwen3:14b'],
    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      attempt++;
      seenCalls.push({
        chars: req.messages.reduce((n, m) => n + m.content.length, 0),
        numCtx: req.numCtx,
        msgs: req.messages.length,
      });
      if (attempt === 1) {
        yield call('r1', 'read_file', { path: 'big.txt' });
        yield { type: 'usage', input: 4_000, output: 30 };
        return;
      }
      if (attempt === 2) {
        // Simulate a local CUDA OOM on step 2
        throw new ProviderError('llama runner process has terminated: CUDA out of memory', 500);
      }
      yield* text('Recovered cleanly after shrinking context.');
    },
  });

  const events: ChatEvent[] = [];
  for await (const ev of runTurn(app, conv.id, 'Read big.txt and summarize it.')) events.push(ev);

  assert.equal(attempt, 3, 'step 1 tool call + step 2 OOM + step 2 compacted retry');
  assert.ok(events.some((e) => e.type === 'notice' && e.kind === 'compact'), 'emits compact notice on OOM recovery');
  assert.ok(!events.some((e) => e.type === 'error'), 'recovers without surfacing an error');
  assert.ok(events.some((e) => e.type === 'token' && e.text.includes('Recovered cleanly')));
  assert.ok(seenCalls[2]!.chars < seenCalls[1]!.chars, 'retry sends a smaller compressed payload');
  if (seenCalls[1]!.numCtx && seenCalls[1]!.numCtx > 8192) {
    assert.ok((seenCalls[2]!.numCtx ?? Infinity) < seenCalls[1]!.numCtx!, 'local OOM retry steps down numCtx');
  }
});

// ---------------------------------------------------------------------------
// 2. Shell output condenser
// ---------------------------------------------------------------------------

test('shell-condense: preserves small/non-test outputs and condenses large test/build output while writing full raw log', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);

  assert.equal(isCondensableCommand('npm test'), true);
  assert.equal(isCondensableCommand('npx tsc --noEmit'), true);
  assert.equal(isCondensableCommand('cargo test'), true);
  assert.equal(isCondensableCommand('ls -la'), false);
  assert.equal(isCondensableCommand('git diff'), false);
  for (const command of ['echo npm test', 'cat ./jest/results.log', 'printf "pytest"', 'git show make']) assert.equal(isCondensableCommand(command), false);

  const small = '[exit code 0, 0.2s]\nok 1 - passes\n# pass 1\n# fail 0';
  assert.equal(condenseShellOutput('npm test', small, { logDir: dir }).condensed, false);

  const nonTestLarge = 'a\n'.repeat(3_000);
  assert.equal(condenseShellOutput('cat big.log', nonTestLarge, { logDir: dir }).condensed, false);

  const lines: string[] = ['[exit code 1, 12.4s]'];
  for (let i = 1; i <= 180; i++) lines.push(`ok ${i} - passing test case number ${i} with descriptive label`);
  lines.push('not ok 181 - parser rejects malformed header');
  lines.push('  AssertionError [ERR_ASSERTION]: expected 400 to equal 200');
  lines.push('    at test/parser.test.ts:44:12');
  for (let i = 182; i <= 260; i++) lines.push(`ok ${i} - another passing test case ${i}`);
  lines.push('# tests 260');
  lines.push('# pass 259');
  lines.push('# fail 1');
  const raw = lines.join('\n');

  const out = condenseShellOutput('npm test', raw, { logDir: dir });
  assert.equal(out.condensed, true);
  assert.ok(out.text.length < raw.length * 0.4, `expected major reduction (${out.text.length} vs ${raw.length})`);
  assert.match(out.text, /\[Condensed test\/build output:/);
  assert.match(out.text, /not ok 181 - parser rejects malformed header/);
  assert.match(out.text, /AssertionError/);
  assert.match(out.text, /# fail 1/);
  assert.ok(out.logPath && existsSync(out.logPath), 'writes full raw output log to disk');
  assert.equal(readFileSync(out.logPath!, 'utf8'), raw);
  if (process.platform !== 'win32') assert.equal(statSync(out.logPath!).mode & 0o077, 0);
  const again = condenseShellOutput('npm test', raw, { logDir: dir });
  assert.notEqual(again.logPath, out.logPath);
});

// ---------------------------------------------------------------------------
// 3. Static-prefix / dynamic-suffix prompt-cache stability (src/persona.ts)
// ---------------------------------------------------------------------------

test('persona: splitStaticSystemPrompt keeps static prefix byte-identical when agenda, time, inner state, and memories change', (t) => {
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const p1 = buildSystemPrompt(app.persona, {
    now: new Date('2026-12-15T12:00:00Z'),
    ownerName: 'Frank',
    tools: ['todo', 'remind', 'read_file'],
    agenda: '## On the list right now\n- Buy milk',
    memories: '- (2026-12-14) Likes dark roast coffee',
    inner: 'Feeling focused',
    coding: true,
  });
  const p2 = buildSystemPrompt(app.persona, {
    now: new Date('2026-12-15T12:15:00Z'),
    ownerName: 'Frank',
    tools: ['todo', 'remind', 'read_file'],
    agenda: '## On the list right now\n- Ship 6.8.0\n- Review PR',
    memories: '- (2026-12-15) Uses Node 24 native TS',
    inner: 'Feeling energetic',
    coding: true,
  });

  const s1 = splitStaticSystemPrompt(p1);
  const s2 = splitStaticSystemPrompt(p2);
  assert.equal(s1.staticPrefix, s2.staticPrefix, 'static prefix stays byte-identical across turns for prompt caching');
  assert.notEqual(s1.dynamicSuffix, s2.dynamicSuffix);
  assert.match(s1.dynamicSuffix, /Buy milk/, 'agenda lives in dynamic suffix');
  assert.match(s2.dynamicSuffix, /Ship 6\.8\.0/, 'updated agenda lives in dynamic suffix');
});

// ---------------------------------------------------------------------------
// 4. Repo lessons, WorkingSetTracker, rankedContext, and LoopBreaker
// ---------------------------------------------------------------------------

test('coding-context & coding-run: extractRepoLessons, WorkingSetTracker ranking boost, and 2-failure LoopBreaker', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', type: 'module', engines: { node: '>=24.0.0' }, scripts: { check: 'node --test', typecheck: 'tsc' } }),
  );
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, erasableSyntaxOnly: true, rewriteRelativeImportExtensions: true } }),
  );
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'alpha.ts'), 'export function alpha() { return 1; }\n');
  writeFileSync(join(dir, 'src', 'beta.ts'), 'export function beta() { return 2; }\n');
  writeFileSync(join(dir, 'src', 'gamma.ts'), 'export function gamma() { return 3; }\n');

  const lessons = extractRepoLessons(dir);
  assert.ok(lessons);
  assert.match(lessons!, /Node >=24\.0\.0/);
  assert.match(lessons!, /ESM/);
  assert.match(lessons!, /erasableSyntaxOnly/);
  assert.match(lessons!, /explicit \.ts import extensions/);

  const tracker = new WorkingSetTracker();
  tracker.observe([
    R('read_file', { path: 'src/beta.ts' }, 'content'),
    R('edit_file', { path: 'src/gamma.ts', old_string: '2', new_string: '3' }, 'Edited'),
  ]);
  const snap = tracker.snapshot();
  assert.deepEqual(snap.edited, ['src/gamma.ts']);
  assert.deepEqual(snap.read, ['src/beta.ts']);
  assert.match(tracker.summaryLine()!, /modified: src\/gamma\.ts/);
  assert.match(tracker.summaryLine()!, /inspected: src\/beta\.ts/);

  const maps = new CodeMaps({ cacheDir: join(dir, '.codemap-cache') });
  t.after(() => maps.stop());
  const { store } = await maps.until(dir, 2000);
  const ranked = rankedContext(store, 'check the module', [], snap);
  const lines = ranked.split('\n').filter(Boolean);
  assert.ok(lines[0]!.startsWith('src/gamma.ts:'), `edited working-set file ranks first, got: ${lines[0]}`);
  assert.ok(lines[1]!.startsWith('src/beta.ts:'), `read working-set file ranks second, got: ${lines[1]}`);

  const grounding = await codingGrounding(dir, 'check the module', maps, snap);
  assert.match(grounding, /Repo rules:/);

  // Normalized failure signature strips paths, line:col, and durations.
  assert.equal(
    normalizeFailureSignature('AssertionError at C:\\repo\\a.ts:12:4 in 45ms'),
    normalizeFailureSignature('AssertionError at /tmp/work/b.ts:99:1 in 120ms'),
  );

  // LoopBreaker fires at 2 consecutive identical failures, not 1, not again for same signature, and resets on pass.
  const lb = new LoopBreaker();
  const fail1 = R('shell', { command: 'npm test' }, '[exit code 1, 1.1s]\nAssertionError at src/a.ts:10:2: expected 1');
  const fail2 = R('shell', { command: 'npm test' }, '[exit code 1, 1.4s]\nAssertionError at src/a.ts:22:5: expected 1');
  const fail3 = R('shell', { command: 'npm test' }, '[exit code 1, 1.8s]\nAssertionError at src/a.ts:22:5: expected 1');
  const pass = R('shell', { command: 'npm test' }, '[exit code 0, 0.9s]\n# pass 5');

  assert.equal(lb.observe([fail1], 'Frank'), undefined, 'first failure does not nudge');
  const nudge = lb.observe([fail1, fail2], 'Frank');
  assert.ok(nudge && /Loop check/.test(nudge), 'second identical failure triggers root-cause reflection nudge');
  assert.equal(lb.observe([fail1, fail2, fail3], 'Frank'), undefined, 'nudges at most once per signature before pass');
  assert.equal(lb.observe([fail1, fail2, fail3, pass], 'Frank'), undefined);
  // After passing, a new streak of 2 can nudge again.
  assert.equal(lb.observe([fail1, fail2, fail3, pass, fail1], 'Frank'), undefined);
  assert.ok(lb.observe([fail1, fail2, fail3, pass, fail1, fail2], 'Frank'), 'streak resets after pass');
});

// ---------------------------------------------------------------------------
// 5. Intent-aware memory routing, hybrid RRF fusion, and MemoryTidy containment dedup
// ---------------------------------------------------------------------------

test('memory-rank & memory: coding intent suppresses unrelated personal standing clutter and hybrid FTS5+vector RRF boosts dual hits', (t) => {
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  const mem = app.memory!;
  const conv = app.store.createConversation({ title: 'Dev', mode: 'coding' });

  const selfId = mem.add({ kind: 'self', content: 'I really love rainy Sunday mornings with Jazz music', happenedOn: '2026-12-14', conversationId: null, sourceMessageId: null }).id;
  const reflId = mem.add({ kind: 'reflection', content: 'We laughed a lot about gardening this week', happenedOn: '2026-12-14', conversationId: null, sourceMessageId: null }).id;
  const decId = mem.add({ kind: 'decision', content: 'Always keep erasable TypeScript syntax with explicit .ts extensions in this repo', happenedOn: '2026-12-14', conversationId: null, sourceMessageId: null }).id;
  const dualId = mem.add({ kind: 'fact', content: 'SQLite WAL checkpoint runs during backup compaction in store.ts', happenedOn: '2026-12-14', conversationId: null, sourceMessageId: null }).id;
  const vecOnlyId = mem.add({ kind: 'fact', content: 'Database persistence layer handles snapshot archiving cleanly', happenedOn: '2026-12-14', conversationId: null, sourceMessageId: null }).id;

  // Standing-only query ("continue") in coding intent should keep decision but omit unrelated self/reflection standing notes.
  const codingInj = selectMemories(mem, {
    userText: 'continue',
    conversationId: conv.id,
    oldestHistoryId: 0,
    budgetChars: 3000,
    today: '2026-12-15',
    intent: 'coding',
  });
  assert.ok(codingInj.ids.includes(decId), 'coding intent keeps decisions');
  assert.ok(!codingInj.ids.includes(selfId), 'coding intent omits unrelated standing self notes');
  assert.ok(!codingInj.ids.includes(reflId), 'coding intent omits unrelated standing reflections');

  // Personal intent keeps standing self/reflection notes as before.
  const personalInj = selectMemories(mem, {
    userText: 'continue',
    conversationId: conv.id,
    oldestHistoryId: 0,
    budgetChars: 3000,
    today: '2026-12-15',
    intent: 'personal',
  });
  assert.ok(personalInj.ids.includes(selfId), 'personal intent preserves standing self notes');

  // Hybrid FTS5 + vector RRF: dualId matches both FTS5 ("SQLite WAL checkpoint") and vector; vecOnlyId matches only vector with same cosine score.
  const dualMem = mem.get(dualId)!;
  const vecMem = mem.get(vecOnlyId)!;
  const ranked = rankMemories(mem, {
    query: 'SQLite WAL checkpoint',
    conversationId: conv.id,
    oldestHistoryId: 0,
    today: '2026-12-15',
    intent: 'coding',
    related: [
      { memory: vecMem, score: 0.72 },
      { memory: dualMem, score: 0.72 },
    ],
  });
  const dualPos = ranked.findIndex((r) => r.memory.id === dualId);
  const vecPos = ranked.findIndex((r) => r.memory.id === vecOnlyId);
  assert.ok(dualPos >= 0 && vecPos >= 0 && dualPos < vecPos, `dual FTS+vector hit (${dualPos}) outranks vector-only hit (${vecPos})`);
});

test('memory-tidy: merges containment near-duplicates keeping richer note, while respecting polarity and numbers', async (t) => {
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  const mem = app.memory!;
  const tidy = new MemoryTidy(app, app.store.db);
  tidy.setSettings({ on: true, model: 'local' });

  // Containment near-duplicate: shorter note's content words are 100% contained in the richer note (delta <= 6 words).
  const shortNote = mem.add({ kind: 'fact', content: 'Frank prefers dark roast espresso', happenedOn: '2026-12-10', conversationId: null, sourceMessageId: null });
  const richNote = mem.add({ kind: 'fact', content: 'Frank prefers dark roast espresso in the morning before coding', happenedOn: '2026-12-12', conversationId: null, sourceMessageId: null });

  // Polarity guard: must NOT merge.
  const posNote = mem.add({ kind: 'fact', content: 'Frank enjoys cilantro on tacos', happenedOn: '2026-12-10', conversationId: null, sourceMessageId: null });
  const negNote = mem.add({ kind: 'fact', content: 'Frank does not enjoy cilantro on tacos', happenedOn: '2026-12-12', conversationId: null, sourceMessageId: null });

  // Number guard: must NOT merge.
  const n1 = mem.add({ kind: 'fact', content: 'Server runs on port 3000', happenedOn: '2026-12-10', conversationId: null, sourceMessageId: null });
  const n2 = mem.add({ kind: 'fact', content: 'Server runs on port 3001 locally', happenedOn: '2026-12-12', conversationId: null, sourceMessageId: null });

  const run = await tidy.run('now');
  assert.equal(run.merged, 1, 'merges only the safe containment near-duplicate');
  assert.equal(mem.get(shortNote.id)!.supersededBy, richNote.id, 'shorter note is superseded by the richer note');
  assert.equal(mem.get(richNote.id)!.supersededBy, null);
  assert.equal(mem.get(posNote.id)!.supersededBy, null, 'polarity difference prevents merge');
  assert.equal(mem.get(negNote.id)!.supersededBy, null);
  assert.equal(mem.get(n1.id)!.supersededBy, null, 'number difference prevents merge');
  assert.equal(mem.get(n2.id)!.supersededBy, null);
});

test('compact: autoFoldDue lowers thrash threshold when context fill ratio is >= 85%', (t) => {
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  app.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' }],
    defaultProviderId: 'p',
    defaultModel: 'test',
    lean: { compact: { auto: true, at: 0.7 } },
  } as never);
  const conv = app.store.createConversation({ title: 'Coding', mode: 'coding' });
  const baseFill = contextFill(app, conv);
  // Simulate a prior fold notice, then 14 foldable messages (between 12 and 24, with only 1 user msg).
  // At ~75% fill (<85%) thrash guard still requires 24 steps; once fill crosses >=85%, 12 steps suffices.
  app.store.addMessage(conv.id, 'notice', 'compact:Earlier messages tidied');
  app.store.addMessage(conv.id, 'user', 'Build the feature');
  const perStepMid = Math.max(200, Math.floor((baseFill.budget * 0.72) / 14));
  for (let i = 0; i < 7; i++) {
    const cid = `tc_${i}`;
    app.store.addMessage(conv.id, 'assistant', `Step ${i}: ` + 'a'.repeat(perStepMid), { toolCalls: [{ id: cid, name: 'shell', arguments: { command: 'npm test' } }] });
    app.store.addMessage(conv.id, 'tool', `Out ${i}: ` + 'b'.repeat(perStepMid), { toolCallId: cid, name: 'shell', status: 'ok' });
  }
  assert.equal(autoFoldDue(app, conv), false, 'below 85% fill, 15 foldable steps waits for 24-step thrash floor');
  const extra = Math.max(500, Math.floor(baseFill.budget * 0.25));
  app.store.addMessage(conv.id, 'assistant', 'c'.repeat(extra));
  assert.equal(autoFoldDue(app, conv), true, 'at >=85% fill, 16 foldable steps triggers autoFoldDue without waiting for 24');
});

test('overflow preserves later corrections, active boundaries and the complete newest parallel tool group', () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'Review changes' }];
  for (let i = 0; i < 6; i++) {
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: String(i), name: 'read_file', arguments: { path: 'a' } }] },
      { role: 'tool', name: 'read_file', toolCallId: String(i), content: 'data'.repeat(900) });
    if (i === 2) messages.push({ role: 'user', content: 'Do not push' }, { role: 'system', content: 'Read only' });
  }
  const calls = Array.from({ length: 5 }, (_, i) => ({ id: 'new' + i, name: 'read_file', arguments: { path: 'b' } }));
  messages.push({ role: 'assistant', content: '', toolCalls: calls });
  for (const c of calls) messages.push({ role: 'tool', name: 'read_file', toolCallId: c.id, content: 'latest' });
  const out = compressMessagesForOverflow(messages, { level: 3 }).messages;
  assert.deepEqual(out.filter(m => m.role === 'user').map(m => m.content), ['Review changes', 'Do not push']);
  assert.ok(out.some(m => m.role === 'system' && m.content === 'Read only'));
  assert.deepEqual(out.slice(-6), messages.slice(-6));
});

test('compaction requires matching results before claiming file changes', () => {
  const ledger = buildCodingLedger([
    { role: 'assistant', content: '', toolCalls: ['missing', 'denied', 'failed', 'good'].map(id => ({ id, name: 'edit_file', arguments: { path: id + '.ts' } })) },
    { role: 'tool', toolCallId: 'denied', name: 'edit_file', content: 'Denied by owner.' },
    { role: 'tool', toolCallId: 'failed', name: 'edit_file', content: 'Error: stale' },
    { role: 'tool', toolCallId: 'good', name: 'edit_file', content: 'Edited good.ts.' },
  ]);
  assert.match(ledger, /Files modified: good.ts/);
  assert.doesNotMatch(ledger, /Files modified:.*(?:missing|failed|denied)\.ts/);
});

test('live and compacted working sets use the same batch paths, including overrides', () => {
  const args = { path: 'base.ts', edits: [{ old_string: 'a', new_string: 'b' }, { path: 'second.ts', old_string: 'a', new_string: 'c' }] };
  const tracker = new WorkingSetTracker();
  tracker.observe([R('edit_file', args), R('write_file', { path: 'denied.ts' }, '', 'denied')]);
  assert.deepEqual(tracker.snapshot().edited, ['base.ts', 'second.ts']);
  const ledger = buildCodingLedger([
    { role: 'assistant', content: '', toolCalls: [{ name: 'edit_file', arguments: args, id: 'a' }, { name: 'write_file', arguments: { path: 'denied.ts' }, id: 'b' }] },
    { role: 'tool', toolCallId: 'a', name: 'edit_file', receiptStatus: 'ok', content: 'Done' },
    { role: 'tool', toolCallId: 'b', name: 'write_file', receiptStatus: 'denied', content: 'Wrote 10 bytes to denied.ts.' },
  ]);
  assert.match(ledger, /Files modified: base.ts, second.ts/);
  assert.doesNotMatch(ledger, /denied.ts/);
});

test('remote GPU terminology never triggers local context shrink or a second tool execution', async t => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-15T12:00:00Z') });
  t.after(() => { app.store.close(); cleanup(); });
  app.settings.update({ providers: [{ id: 'remote', label: 'Remote', kind: 'openai-compatible', local: false, baseUrl: 'https://synthetic.invalid' }], defaultProviderId: 'remote', defaultModel: 'fixture', disclosureAcceptedAt: app.now().toISOString() });
  let attempts = 0;
  app.providerFactory = config => ({ config, listModels: async () => [], async *stream(): AsyncGenerator<StreamEvent> {
    attempts++;
    throw new ProviderError('CUDA out of memory on remote worker', 400);
  } });
  const events: ChatEvent[] = [];
  for await (const e of runTurn(app, app.store.createConversation().id, 'Check the build.')) events.push(e);
  assert.equal(attempts, 1);
  assert.ok(events.some(e => e.type === 'error'));
  assert.ok(!events.some(e => e.type === 'notice' && e.kind === 'compact'));
  assert.equal(isLocalOomError('KV cache set to 1024, VRAM enabled'), false);
});

test('the managed shell log directory retains at most twenty detailed results', () => {
  const logs = Array.from({ length: 21 }, () => condenseShellOutput('npm test', 'ok 1 - fixture\n'.repeat(1000), { logDir: defaultShellLogDir }).logPath!);
  assert.ok(logs.every(Boolean));
  assert.ok(!existsSync(logs[0]));
  assert.ok(logs.slice(1).every(path => existsSync(path)));
});
