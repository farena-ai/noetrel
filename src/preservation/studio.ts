import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { companionDirs, retireCompanionDir } from '../companions.ts';
import { Store } from '../store.ts';
import { selectMemories, MemoryStore, type MemoryKind } from '../memory.ts';
import { PlannerStore } from '../planner.ts';
import { PeopleStore } from '../people.ts';
import { LifeStore } from '../life.ts';
import { buildSystemPrompt, validatePersona, type Persona } from '../persona.ts';
import { draftPersona, personaRefusal } from '../movein/text.ts';
import { TRAITS } from '../traits.ts';
import { inspectHome, permitted, type Entry } from './catalog.ts';
import { digest, hashFile } from './vault.ts';
export { inspectHome } from './catalog.ts';

type Report = ReturnType<typeof inspectHome>;
export interface Trial {
  model: string;
  provider: string;
  question: string;
  response: string;
  required: string[];
  forbidden: string[];
}
export function compare(trials: Trial[]) {
  return trials.map((t) => {
    if (
      !t.model?.trim() ||
      !t.provider?.trim() ||
      !t.question?.trim() ||
      !t.response?.trim() ||
      !t.required.length ||
      [...t.required, ...t.forbidden].some((x) => !x.trim())
    )
      throw Error('Incomplete behavioral trial');
    const includes = (s: string) => t.response.toLowerCase().includes(s.toLowerCase());
    return { model: t.model, provider: t.provider, question: digest(t.question), passed: t.required.every(includes) && !t.forbidden.some(includes) };
  });
}
export interface Plan {
  fingerprint: string;
  name: string;
  age: number;
  pronouns: 'she' | 'he' | 'they';
  accepted: string[];
  operations: Record<string, string>;
  telegram: Record<string, string>;
  trials: Trial[];
  recall?: { cue: string; expect: string[]; exclude: string[] }[];
  traits?: Persona['traits'];
  archiveReviewed: boolean;
  unmapped?: Record<string, string>;
  quiet?: { start: number; end: number; maxPerDay: number };
}
const payload = ['sara.db', 'persona.json', 'settings.json', 'baseline.json'];
const save = (p: string, obj: unknown) => writeFileSync(p, JSON.stringify(obj) + '\n', { flag: 'wx', mode: 0o600 });
const load = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
function timestamp(s: string) {
  const ms = /^\d{13}$/.test(s) ? Number(s) : /^\d{10}(?:\.\d+)?$/.test(s) ? Number(s) * 1000 : Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}
function dateOf(s: string) {
  return timestamp(s).slice(0, 10);
}
const classify = (e: Entry): MemoryKind => {
  switch (e.family) {
    case 'identity':
    case 'opinion':
    case 'document':
      return 'self';
    case 'intent':
      return 'promise';
    case 'episode':
      return 'milestone';
    case 'decision':
      return 'decision';
    case 'feeling':
    case 'communication':
      return 'reflection';
    default:
      return 'fact';
  }
};
function personaFor(plan: Plan, lines: string[]) {
  const base = validatePersona({
    name: plan.name,
    age: plan.age,
    pronouns: plan.pronouns,
    summary: plan.name,
    background: [],
    personality: [],
    speech: [],
    boundaries: [],
    traits: plan.traits,
  });
  const file = { path: 'identity', name: 'SOUL.md', text: lines.join('\n\n') };
  if (!lines.length || personaRefusal([file])) throw Error('Review an adult identity before rehearsal');
  const draft = draftPersona('Reviewed identity', [file], base, { name: plan.name, adultOn: false, ownerName: '', scrub: (s) => s });
  const sheet = validatePersona({ ...draft.sheet, name: base.name, age: base.age, pronouns: base.pronouns });
  return { sheet, overflow: draft.notes, excluded: draft.leftOut.length + draft.notes.filter((n) => !permitted(n.text)).length };
}
export function checkDials(sheet: Persona) {
  return TRAITS.filter((d) => {
    const render = (v: number) =>
      [false, true]
        .map((coding) =>
          buildSystemPrompt(validatePersona({ ...sheet, traits: { ...sheet.traits, [d.id]: v } }), {
            now: new Date(0),
            personalCharacter: true,
            coding,
          }),
        )
        .join('\n');
    return new Set(Array.from({ length: 11 }, (_, v) => render(v))).size === 11;
  }).map((d) => d.id);
}
function routeReview(r: Report, p: Plan) {
  const ids = new Set<string>();
  return r.routes.map((x) => {
    const decision = p.telegram[x.ref];
    const ok = !!x.target && decision === x.target && !ids.has(x.target);
    if (ok) ids.add(x.target);
    return { ref: x.ref, action: decision === 'retire' ? 'retire' : ok ? 'pair separately' : 'blocked' };
  });
}
function checksums(dir: string) {
  return Object.fromEntries(
    payload.map((n) => {
      const path = join(dir, n);
      if (!lstatSync(path).isFile()) throw Error('Unexpected rehearsal payload');
      return [n, hashFile(path)];
    }),
  );
}
export function rehearse(home: string, shadow: string, p: Plan) {
  if (existsSync(shadow)) throw Error('Use a new rehearsal directory');
  const report = inspectHome(home);
  if (report.fingerprint !== p.fingerprint) throw Error('Source changed. Review again.');
  const accepted = new Set(p.accepted),
    selected: Entry[] = [],
    lines: string[] = [];
  const second = inspectHome(home, (e) => {
    if (!accepted.delete(e.ref)) return;
    if (e.hold || (e.family === 'evidence' && report.corrections.includes(e.source.split(':')[0] + '#' + e.status.split(' #')[1])))
      throw Error('Selected record is held');
    if (e.family === 'document' && !e.source.startsWith('memories/') && e.source !== 'TOOLS.md') lines.push(e.text);
    else selected.push(e);
  });
  if (accepted.size || second.fingerprint !== report.fingerprint) throw Error('Unknown or changed records');
  // Preserve dialogue order across stores even if insertion order differs from event time.
  selected.sort((a, b) => timestamp(a.when).localeCompare(timestamp(b.when)));
  const { sheet, overflow, excluded } = personaFor(p, lines);
  if (!permitted(sheet.name) || !['she', 'he', 'they'].includes(p.pronouns)) throw Error('Invalid identity name');
  const routes = routeReview(report, p);
  const unresolved = report.operations.filter((o) => {
    const disposition = p.operations[o.ref];
    if (typeof disposition === 'string' && /^task: .{3,200}$/.test(disposition) && permitted(disposition.slice(6))) return false;
    return disposition !== 'retire' && disposition !== 'archive' && !/^rebuilt: .{3,200}$/.test(disposition ?? '');
  }).length;
  const trials = compare(p.trials);
  const dials = checkDials(sheet);
  const blockers: string[] = [];
  if (
    report.unmapped.some((table) => !['archive', 'exclude'].includes(p.unmapped?.[table] ?? '')) ||
    Object.keys(p.unmapped ?? {}).some((table) => !report.unmapped.includes(table))
  )
    blockers.push('review each unmapped table');
  if (report.identityFields.invalid || report.identityFields.fields !== report.identityFields.readable)
    blockers.push('review unsupported identity fields');
  if (Object.values(report.history).some(h=>h.ambiguous||h.ownership.unbound||h.capabilities.conflicts))
    blockers.push('resolve ownership and revision conflicts');
  if (report.invalidCorrections.length) blockers.push('resolve correction targets');
  if (report.omitted.some((n) => /^(?:profiles|\.profiles)$/i.test(n))) blockers.push('select a single frozen profile');
  if (report.duplicates.length) blockers.push('duplicate databases');
  if (new Set(p.accepted).size !== p.accepted.length) blockers.push('duplicate record approvals');
  if (p.archiveReviewed !== true) blockers.push('review omissions and archived records');
  if (unresolved) blockers.push('unresolved operations');
  if (routes.some((r) => r.action === 'blocked')) blockers.push('unverified recipients');
  if (!trials.length || trials.some((t) => !t.passed)) blockers.push('behavioral evidence');
  if (dials.length !== TRAITS.length) blockers.push('personality controls');
  if (excluded) blockers.push('excluded identity lines');
  const q = p.quiet;
  if (
    q &&
    (![q.start, q.end].every((n) => Number.isInteger(n) && n >= 0 && n < 24) || !Number.isInteger(q.maxPerDay) || q.maxPerDay < 0 || q.maxPerDay > 10)
  )
    throw Error('Invalid outreach policy');
  const dir = mkdtempSync(join(dirname(shadow), '.rehearse-'));
  try {
    save(join(dir, 'persona.json'), sheet);
    save(join(dir, 'baseline.json'), { privatePreservation: true, sheet, source: report.fingerprint });
    save(join(dir, 'settings.json'), {
      providers: [],
      persona: { innerLife: false },
      telegram: { enabled: false, mirror: false, allowOthers: false },
      discord: { enabled: false },
      proactive: { enabled: false, ...(q ? { quietStart: q.start, quietEnd: q.end, maxPerDay: q.maxPerDay } : {}) },
    });
    const store = new Store(join(dir, 'sara.db'));
    const messageKeys = new Map<string, string>();
    const seen = new Set<string>(),
      rooms = new Map<string, string>();
    const created: Record<string, number> = {};
    const recall: boolean[] = [];
    const linked = new Map<string, Entry[]>();
    for (const e of selected) {
      if (!e.person || !['feeling', 'episode', 'decision', 'intent'].includes(e.family)) continue;
      const subject = JSON.stringify([e.source.split(':')[0], e.person]);
      linked.set(subject, [...(linked.get(subject) ?? []).slice(-7), e]);
    }
    let duplicates = 0;
    const bump = (s: string) => (created[s] = (created[s] ?? 0) + 1);
    try {
      const memory = new MemoryStore(store.db),
        people = new PeopleStore(store.db),
        life = new LifeStore(store.db);
      store.db.exec('BEGIN');
      const personIds = new Map<string, number>();
      const anchor = store.createConversation({ channel: 'import-hermes', title: 'Reviewed history', channelKey: randomUUID() });
      function add(kind: MemoryKind, text: string, ref: string, day: string, pin = false) {
        const row = memory.add({
          kind,
          content: text,
          conversationId: anchor.id,
          sourceMessageId: null,
          happenedOn: day || new Date().toISOString().slice(0, 10),
          evidence: 'Imported record ' + ref + (day ? '' : ' (source date unknown)'),
        });
        if (pin) memory.setPinned(row.id, true);
        bump(kind);
      }
      for (const n of overflow) if (permitted(n.text)) add('self', n.text, digest(n.text), '', n.pinned);
      const planner = new PlannerStore(store.db);
      for (const o of report.operations) {
        const choice = p.operations[o.ref];
        if (typeof choice !== 'string' || !/^task: .{3,200}$/.test(choice) || !permitted(choice.slice(6))) continue;
        const schedule = o.active && !o.scripted ? o.schedule : undefined;
        planner.addTask({
          title: choice.slice(6),
          notes: 'Manual review only. No imported code or destination. Source ' + o.ref,
          dueAt: schedule?.dueAt ?? null,
          repeat: schedule?.repeat,
        });
        bump('tasks');
      }
      // Resolve by source identity and store, never by a matching display name.
      const subject = (e: Entry) => JSON.stringify([e.source.split(':')[0], e.person]);
      for (const e of selected.filter((e) => e.family === 'person')) {
        if (!e.person || personIds.has(subject(e))) throw Error('Ambiguous person identity');
        const person = people.create({ name: e.text, private: true, status: 'proposed', notes: 'Source ' + e.ref });
        personIds.set(subject(e), person.id);
        bump('people');
      }
      for (const e of selected) {
        if (e.family === 'person') continue;
        const day = dateOf(e.when),
          person = e.person ? 'Subject ' + e.person + ' — ' : '';
        const key = digest(JSON.stringify([e.family, e.source, e.person, e.text, e.when, e.pinned]));
        if (e.family !== 'dialogue' && seen.has(key)) {
          duplicates++;
          continue;
        }
        seen.add(key);
        if (e.family === 'relation') {
          const id = personIds.get(subject(e));
          if (!id) throw Error('Review the linked person first');
          const added = people.addFact(id, {
            content: e.text,
            private: true,
            conversationId: anchor.id,
            happenedOn: day || new Date().toISOString().slice(0, 10),
            evidence: 'Reviewed relationship ' + e.ref,
          });
          if (added) bump('privateFacts');
          else duplicates++;
          continue;
        }
        if (e.family === 'dialogue') {
          if (e.messageKey) {
            const hash = digest(JSON.stringify([e.speaker, e.authorRole, e.text]));
            if (messageKeys.has(e.messageKey)) {
              if (messageKeys.get(e.messageKey) !== hash) blockers.push('conflicting platform message');
              duplicates++;
              continue;
            }
            messageKeys.set(e.messageKey, hash);
          }
          const room = digest(e.source + '\0' + e.room);
          let id = rooms.get(room);
          if (!id) {
            id = store.createConversation({ title: 'Archived dialogue ' + (rooms.size + 1), channel: 'import-hermes', channelKey: room }).id;
            rooms.set(room, id);
          }
          const msg = store.addMessage(
            id,
            (e.authorRole || e.speaker) === 'assistant' ? 'assistant' : 'user',
            'Quoted history — ' + e.speaker + ': ' + e.text,
            {
              imported: true,
              importedFrom: 'hermes',
              speakerExcluded: true,
              source: e.ref,
            },
          );
          if (day) store.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(timestamp(e.when), msg.id);
          bump('dialogue');
          continue;
        }
        const text = person + e.text;
        const active = !/done|complete|closed|fail|resolved|stopped/.test(e.status);
        if (e.family === 'project' || (e.family === 'opinion' && /interests|curiosities/.test(e.source))) {
          const t = life.addThread(text, day || new Date().toISOString().slice(0, 10), {
            note: 'Imported history. Check current progress before assuming it is still active.',
          });
          if (!active) life.updateThread(t.id, { status: 'done' });
          bump('threads');
        }
        const kind = e.source.startsWith('memories/') ? 'fact' : classify(e);
        const prefix =
          e.family === 'decision'
            ? 'Historical decision or reported outcome, unverified: '
            : e.family === 'intent'
              ? 'Past intention, no action authorized: '
              : e.family === 'feeling'
                ? 'Past feeling: '
                : e.family === 'communication'
                  ? 'Reported preference, no permission: '
                  : '';
        add(kind === 'promise' && !active ? 'reflection' : kind, prefix + text, e.ref, day, e.pinned);
      }
      // Deterministic reflection, never a claim of completion or a newly scheduled task.
      for (const rows of linked.values()) {
        const episode = rows.findLast((x) => x.family === 'episode');
        const response = rows.findLast((x) => x.family === 'feeling' || x.family === 'decision');
        if (!episode || !response || !dateOf(episode.when) || dateOf(episode.when) !== dateOf(response.when)) continue;
        add(
          'reflection',
          'Same-day reports about ' +
            episode.person +
            ', no causal link inferred: ' +
            JSON.stringify([episode.text.slice(0, 300), response.text.slice(0, 300)]),
          digest(episode.ref + response.ref),
          dateOf(episode.when),
        );
      }
      for (const check of p.recall ?? []) {
        if (!check.cue.trim() || !check.expect.length || [...check.expect, ...check.exclude].some((x) => !x.trim()))
          throw Error('Incomplete recall test');
        const result = selectMemories(memory, { userText: check.cue, conversationId: 'rehearsal', oldestHistoryId: 0, budgetChars: 3000 });
        const includes = (s: string) => result.text.toLowerCase().includes(s.toLowerCase());
        recall.push(check.expect.every(includes) && !check.exclude.some(includes));
      }
      if (recall.includes(false)) blockers.push('recall mismatch');
      store.db.exec("UPDATE conversations SET archived_at=updated_at WHERE channel='import-hermes'; COMMIT");
    } finally {
      store.close();
    }
    const result = {
      privatePreservation: true,
      id: randomUUID().slice(0, 8),
      source: p.fingerprint,
      plan: digest(JSON.stringify(p)),
      total: report.total,
      archived: report.total - p.accepted.length,
      selected: p.accepted.length,
      reconciliation: {
        selected: Array.from(new Set(p.accepted)),
        sourceCounts: report.counts,
        identityFields: report.identityFields,
        eligibility: report.eligibility,
        history: report.history,
        lineage: report.lineageSummary,
        unmapped: report.unmapped,
        dispositions: p.unmapped ?? {},
        held: report.held,
      },
      duplicates,
      created,
      dials,
      routes,
      unresolved,
      trials,
      recall,
      blockers,
      hashes: checksums(dir),
    };
    save(join(dir, 'review.json'), result);
    const approval = hashFile(join(dir, 'review.json'));
    renameSync(dir, shadow);
    return { ...result, approval };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Publish only the four generated files. Never copy the archive, source tree, scripts or trial material.
export function deploy(root: string, shadow: string, approval: string, home: string) {
  const review = join(shadow, 'review.json'),
    spec = load(review);
  if (hashFile(review) !== approval || !/^[a-f0-9]{8}$/.test(spec.id) || spec.blockers.length || inspectHome(home).fingerprint !== spec.source)
    throw Error('Approval missing, blocked or stale');
  const dirs = companionDirs(root);
  const name = load(join(shadow, 'persona.json')).name.toLowerCase();
  if (
    !existsSync(join(root, 'sara.db')) ||
    dirs.length >= 7 ||
    [root, ...dirs.map((d) => d.dir)].some(
      (dir) => existsSync(join(dir, 'persona.json')) && load(join(dir, 'persona.json')).name.toLowerCase() === name,
    )
  )
    throw Error('Target unavailable or duplicate companion');
  const parent = join(root, 'companions');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!lstatSync(parent).isDirectory()) throw Error('Invalid destination');
  const dest = join(parent, spec.id),
    tmp = mkdtempSync(join(parent, '.install-'));
  try {
    if (existsSync(dest)) throw Error('Already installed');
    for (const n of payload) copyFileSync(join(shadow, n), join(tmp, n));
    if (JSON.stringify(checksums(tmp)) !== JSON.stringify(spec.hashes)) throw Error('Rehearsal changed');
    save(join(tmp, 'companion.json'), { id: spec.id, createdAt: new Date().toISOString(), approval });
    renameSync(tmp, dest);
    return spec.id as string;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
export function rollback(root: string, id: string, approval: string) {
  if (!/^[a-f0-9]{8}$/.test(id) || !/^[a-f0-9]{64}$/.test(approval)) throw Error('Invalid receipt');
  const dir = join(root, 'companions', id);
  if (!lstatSync(join(root, 'companions')).isDirectory() || !lstatSync(dir).isDirectory() || load(join(dir, 'companion.json')).approval !== approval)
    throw Error('Wrong receipt');
  return retireCompanionDir(root, id);
}

// Read only the named installation. A shared space's main bot is never a substitute.
export function verifyPair(root: string, shadow: string, approval: string, plan: Plan) {
  const review = join(shadow, 'review.json');
  if (!/^[a-f0-9]{64}$/.test(approval) || hashFile(review) !== approval) throw Error('Wrong receipt');
  const spec = load(review);
  if (!/^[a-f0-9]{8}$/.test(spec.id) || spec.plan !== digest(JSON.stringify(plan))) throw Error('Approval missing, blocked or stale');
  const dir = join(root, 'companions', spec.id);
  if (!lstatSync(join(root, 'companions')).isDirectory() || !lstatSync(dir).isDirectory() || load(join(dir, 'companion.json')).approval !== approval)
    throw Error('Wrong receipt');
  const cfg = load(join(dir, 'settings.json')).telegram;
  const routes = spec.routes.filter((x: { action: string }) => x.action === 'pair separately');
  if (routes.length !== 1 || !Number.isSafeInteger(cfg?.ownerChatId) || plan.telegram[routes[0].ref] !== String(cfg.ownerChatId))
    throw Error('Unconfirmed owner pairing');
  return { verified: true, enabled: cfg.enabled === true, mirroring: cfg.mirror === true };
}
