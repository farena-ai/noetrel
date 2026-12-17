import { realpathSync } from 'node:fs';
import { fingerprint as hash, valid } from './ledger78.ts';
import { atomic, pin, type Review, verifyPlan } from './review710.ts';
import { type Host, type Program, validateProgram, readField } from './programs.ts';
import { runAdapter, verifyService } from './adapters79.ts';
import { digest } from './vault.ts';
import { withdrawn } from './reasoning.ts';
type Request = Parameters<typeof runAdapter>[1];
type Service = Parameters<typeof runAdapter>[2][number] & { dependencies: string[] };
interface Grant extends Review {
  program: Program;
  until: number;
  service: string;
  registry: string;
  adapter: Request['adapter'] | 'telegram-owner' | 'planner-task' | 'repair-index' | 'local-summary';
  field?: string;
  input?: string;
  previous?: number;
}
interface Contract {
  grant: Grant;
  service: Service;
  key: string;
  signature: string;
}
const binding = (agent: string, receipt: string) => hash(['portable710', agent, receipt]);
function prepare(h: Host, g: Grant, s: Service, now: number, due: number) {
  const p = g.program;
  validateProgram(h.agent, p);
  const local =
    g.adapter === 'telegram-owner'
      ? 'notify'
      : g.adapter === 'planner-task'
        ? 'task'
        : g.adapter === 'repair-index'
          ? 'repair-index'
          : g.adapter === 'local-summary'
            ? 'summarize'
            : undefined;
  if (
    p.action !== (local ?? 'monitor') ||
    p.portable !== undefined ||
    p.steps ||
    p.pipeline ||
    p.model ||
    (p.route && local !== 'notify') ||
    p.plugin ||
    p.input ||
    p.work ||
    !valid(g.registry) ||
    !Number.isSafeInteger(g.until) ||
    g.until < p.until ||
    now >= g.until ||
    !Number.isSafeInteger(now) ||
    due > now ||
    due < p.due ||
    now >= p.until ||
    s.root !== digest(realpathSync(h.dir)) ||
    !Array.isArray(s.dependencies) ||
    !s.dependencies.length ||
    s.dependencies.length > 4096 ||
    !s.dependencies.every(valid) ||
    new Set(s.dependencies).size !== s.dependencies.length
  )
    throw Error('Invalid portable contract');
  const r: Request = {
    agent: h.agent,
    profile: g.profile,
    service: g.service,
    root: s.root,
    account: s.account,
    revision: s.revision,
    job: p.source,
    at: due,
    expires: Math.min(p.until, due + 86400000),
    adapter: local ? 'check-store' : (g.adapter as Request['adapter']),
  };
  verifyService(h.agent, r, [s]);
  if (local) {
    if (now >= r.expires || g.input !== undefined || g.field !== undefined || g.previous !== undefined)
      throw Error('Unexpected replacement');
    if (
      local === 'notify' &&
      (!p.route?.account ||
        p.route.channel !== 'telegram' ||
        hash(['telegram', p.route.account]) !== s.account ||
        !Number.isSafeInteger(Number(p.route.recipient)))
    )
      throw Error('Unverified owner delivery');
    return undefined;
  }
  if (now >= r.expires || !['check-store', 'inspect-field', 'advance-cursor'].includes(g.adapter)) throw Error('Unsupported operation');
  const bind = hash([h.agent, g.profile]);
  if (g.adapter === 'check-store') {
    if (g.input !== undefined || g.field !== undefined || g.previous !== undefined) throw Error('Unexpected field');
    r.expected = [{ kind: 'read', value: hash([bind, 'quick_check', 'ok']) }];
  } else {
    if (!valid(g.input) || !g.field) throw Error('Missing field');
    const f = readField(h, g.field, now);
    if (hash(f) !== g.input || f.provenance?.profile !== g.profile) throw Error('Unapproved field');
    r.field = g.field;
    r.input = g.input;
    r.expected = [{ kind: 'read', value: g.input }];
    if (g.adapter === 'advance-cursor') {
      if (
        p.minutes ||
        p.calendar ||
        (p.trigger && p.trigger !== 'timer') ||
        !Number.isSafeInteger(g.previous) ||
        g.previous! < 0 ||
        g.previous! >= f.revision
      )
        throw Error('One reviewed advance per field');
      const stream = hash([bind, p.source, g.field]);
      r.previous = g.previous;
      r.expected.push({ kind: 'cursor', value: hash([stream, g.previous, f.revision, g.input]) });
    } else if (g.previous !== undefined) throw Error('Unexpected cursor');
  }
  return r;
}
export function provision(h: Host, g: Grant, registry: Service[], key: string, signature: string) {
  const receipt = verifyPlan(h, g, key, signature);
  if (!Array.isArray(registry) || hash(registry) !== g.registry) throw Error('Unapproved inventory');
  const matches = registry.filter((x) => x.id === g.service);
  if (matches.length !== 1) throw Error('Ambiguous service');
  const service = matches[0];
  if (registry.some((x) => x.agent !== h.agent && (x.account === service.account || x.root === service.root)))
    throw Error('Shared service binding');
  const now = Date.now();
  prepare(h, g, service, Math.max(g.program.due, now), g.program.due);
  return atomic(h, () => {
    const v = pin(h, g.profile, true);
    if (
      withdrawn(v, h.agent, [
        receipt,
        g.reviewer,
        g.registry,
        g.service,
        service.account,
        service.revision,
        g.program.source,
        ...service.dependencies,
      ])
    )
      throw Error('Inactive grant');
    h.db.exec('create table if not exists portability_services(receipt text primary key,profile text,contract text)');
    h.db
      .prepare('insert into portability_services values(?,?,?)')
      .run(receipt, g.profile, v.seal(JSON.stringify({ grant: g, service, key, signature }), binding(h.agent, receipt)));
    return { ...g.program, portable: receipt };
  });
}
export function lease(h: Host, p: Program, now: number, due = p.due) {
  if (!valid(p.portable) || h.agent !== p.agent) throw Error('Wrong service');
  const row = h.db.prepare('select profile,contract from portability_services where receipt=?').get(p.portable);
  if (!row || !valid(row.profile)) throw Error('Unknown grant');
  const v = pin(h, row.profile);
  const { grant: g, service: s, key, signature } = JSON.parse(v.unseal(String(row.contract), binding(h.agent, p.portable))) as Contract;
  if (
    g.profile !== row.profile ||
    verifyPlan(h, g, key, signature) !== p.portable ||
    hash({ ...g.program, portable: p.portable }) !== hash(p) ||
    withdrawn(v, h.agent, [p.portable, g.reviewer, g.registry, g.service, s.revision, s.account, p.source, ...s.dependencies])
  )
    throw Error('Changed grant');
  return { request: prepare(h, g, s, now, due), service: s };
}
export async function execute(h: Host, p: Program, now: number, due: number) {
  const { request, service } = lease(h, p, now, due);
  if (!request) throw Error('Requires native runtime');
  const result = await runAdapter(h, request, [service], now);
  if (!result.compared) throw Error('Missing effects');
  return JSON.stringify({ receipt: p.portable, effects: result.proof, occurrence: result.occurrence });
}
