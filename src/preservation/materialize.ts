import { createPublicKey, sign, verify } from 'node:crypto';
import { decide, type Queue, type Decision } from './recovery.ts';
import { continuityContext, installContinuity, verifiedEndpoint, type ContinuityPlan } from './continuity.ts';
import { mountRecords, privateRecall } from './recall.ts';
import { fingerprint as hash, evaluateTransfer, valid, type Disposition, type Receipt } from './ledger78.ts';
import type { Host } from './programs.ts';

interface Resolution {
  ref: string;
  reason: 'replacement' | 'invalid-aggregate' | 'verified';
  reviewer: string;
  evidence: string;
  at: number;
}
interface Plan extends Omit<ContinuityPlan, 'cards'> {
  profileKey: string;
  candidate: string;
  resolutions?: Resolution[];
  rows: { ref: string; audience: string[]; cue: string; excerpt?: string }[];
}
function source(q: Queue) {
  if (!valid(q.profileKey)) throw Error('Missing installation scope');
  return q.items.map((x) => ({
    agent: q.agent,
    profile: q.profileKey!,
    id: x.ref,
    revision: hash(x),
    critical: x.active !== false && !!(x.critical || x.reason === 'identity'),
  }));
}
function derive(q: Queue, journal: Decision[], resolutions: Resolution[], reviewer?: string) {
  const origins = source(q),
    decision = decide(q, journal),
    states = new Map(decision.decisions as [string, string][]),
    actions = new Map(journal.map((d) => [d.ref, d]));
  const records = new Map(decision.records.map((r) => [r.recordKey ?? r.id, r])),
    reviews = new Map(resolutions.map((r) => [r.ref, r]));
  if (reviews.size !== resolutions.length) throw Error('Duplicate resolution');
  const items: Disposition[] = origins.map((o, i) => {
    const row = q.items[i],
      action = states.get(o.id),
      target =
        records.get(o.id) ??
        (action === 'statement'
          ? decision.records.find(
              (r) =>
                r.id === hash([q.agent, q.fingerprint, o.id, actions.get(o.id)?.correction?.trim(), actions.get(o.id)?.at, 'statement']),
            )
          : undefined);
    const resolution = reviews.get(o.id);
    let disposition: Disposition['disposition'] = target
      ? 'installed'
      : (!row.active && row.active !== undefined) || action === 'retain'
        ? 'sealed'
        : action === 'reject' || action === 'retire'
          ? 'retired'
          : 'pending';
    if (resolution) {
      if (
        !o.critical ||
        !valid(resolution.evidence) ||
        !valid(resolution.reviewer) ||
        reviewer === resolution.reviewer ||
        !Number.isSafeInteger(resolution.at) ||
        resolution.at < (actions.get(o.id)?.at ?? 1) ||
        resolution.at > Date.now()
      )
        throw Error('Independent resolution required');
      if (resolution.reason === 'invalid-aggregate') {
        if (!row.aggregate || row.reason !== 'identity' || action !== 'retain' || target) throw Error('Not a sealed aggregate');
        disposition = 'invalid-aggregate';
      } else if (
        !target ||
        (row.scope === 'task_private' && target.scope !== 'task') ||
        (resolution.reason === 'replacement'
          ? !['replace-task', 'statement', 'confirm'].includes(action ?? '')
          : resolution.reason !== 'verified' || !['accept', 'admit'].includes(action ?? ''))
      )
        throw Error('Unverified resolution');
      reviews.delete(o.id);
    }
    return { ...o, disposition, ...(resolution ? { review: hash(resolution) } : {}), ...(target ? { destination: target.id } : {}) };
  });
  if (reviews.size || decision.records.length !== items.filter((x) => x.destination).length) throw Error('Missing source mapping');
  return { origins, items, records: new Map(decision.records.map((x) => [x.id, x])) };
}
function prepare(h: Host, q: Queue, journal: Decision[], p: Plan) {
  if (q.agent !== h.agent || q.agent !== p.agent || !valid(p.candidate) || q.profileKey !== p.profileKey || p.providerApproved !== true)
    throw Error('Wrong installation');
  const ledger = derive(q, journal, p.resolutions ?? []);
  const byId = new Map(ledger.items.map((x) => [x.id, x]));
  const rows = p.rows.map((r) => {
    const item = byId.get(r.ref),
      record = item?.destination && ledger.records.get(item.destination);
    if (!record || !r.cue.trim() || !Array.isArray(r.audience) || !r.audience.length || new Set(r.audience).size !== r.audience.length)
      throw Error('Unapproved record');
    byId.delete(r.ref);
    if (record.category === 'historical-report' && (r.audience.length !== 1 || r.audience[0] !== 'private-web'))
      throw Error('Private history only');
    const task = record.scope === 'task',
      summary = r.excerpt ?? record.text;
    if (
      task
        ? r.audience.length !== 1 || r.audience[0] !== 'project' || !!r.excerpt
        : r.audience.includes('project') || !summary.trim() || !record.text.includes(summary)
    )
      throw Error('Wrong projection');
    return { r, record, task, summary };
  });
  if (rows.length !== ledger.records.size) throw Error('Missing destination');
  return { ...ledger, rows };
}
export function checkDestination(h: Host, q: Queue, journal: Decision[], p: Plan) {
  if (h.db.prepare('select binding from destination_profile where slot=1').get()?.binding !== hash([q.agent, q.profileKey]))
    throw Error('Foreign profile');
  const { rows } = prepare(h, q, journal, p),
    receipts: Receipt[] = [];
  const distinct = new Set<string>();
  for (const { r, record, task, summary } of rows) {
    const checks: string[] = [];
    for (const audience of r.audience) {
      const endpoint = Object.hasOwn(p.links, audience) ? p.links[audience] : undefined;
      const key = hash([audience, record.context, summary]);
      if (distinct.has(key)) throw Error('Ambiguous destination');
      distinct.add(key);
      const c = {
        channel: endpoint?.channel ?? 'web',
        private: true,
        partner: null,
        mode: task ? 'coding' : 'chat',
        workspace: record.context ?? '',
        channelKey: endpoint?.room ?? endpoint?.account,
      };
      const opts = endpoint
        ? {
            verifiedAudience: verifiedEndpoint(endpoint.channel, endpoint.account, endpoint.room),
            ...(endpoint.room ? { partnerAuthor: { platform: 'discord', id: endpoint.account, name: 'review' } } : {}),
          }
        : { talk: audience === 'voice' };
      const query = (agent: string, privateMode = true) =>
        task
          ? privateRecall(h.db, h.dir, agent, c, {}, r.cue, true)
          : continuityContext(
              h.db,
              h.dir,
              agent,
              { ...c, private: privateMode, partner: endpoint?.room ? true : null },
              opts as Parameters<typeof continuityContext>[4],
              r.cue,
              Date.now(),
            );
      const output = query(h.agent);
      const hit = task
        ? output
            .split('\n')
            .slice(1)
            .some((line) => {
              const t = JSON.parse(line);
              return t.subject === record.subject && t.date === record.when && t.report && summary.includes(t.report);
            })
        : output.includes(JSON.stringify(summary));
      if (
        (audience === 'private-web' && query(h.agent, false).includes(JSON.stringify(summary))) ||
        !hit ||
        query(h.agent === 'canary' ? 'second' : 'canary')
      )
        throw Error('Destination recall or separation failed');
      checks.push(hash([h.agent, p.profileKey, p.candidate, record.id, audience, endpoint, r.cue, summary, output]));
    }
    receipts.push({ ref: r.ref, destination: record.id, checks });
  }
  return receipts;
}
export function materializeReviewed(h: Host, q: Queue, journal: Decision[], p: Plan, key: string) {
  if (createPublicKey(key).asymmetricKeyType !== 'ed25519') throw Error('Candidate key required');
  const { origins, items, rows } = prepare(h, q, journal, p);
  h.db.exec('begin immediate');
  try {
    h.db.exec('create table if not exists destination_profile(slot integer primary key check(slot=1),binding text not null)');
    if (
      h.db.prepare("select 1 from sqlite_master where type='table' and name='identity_archive'").get() &&
      h.db.prepare('select profile from identity_archive where slot=1').get()?.profile !== q.profileKey
    )
      throw Error('Wrong identity profile');
    const binding = hash([q.agent, q.profileKey]);
    h.db.prepare('insert or ignore into destination_profile values(1,?)').run(binding);
    if (h.db.prepare('select binding from destination_profile where slot=1').get()?.binding !== binding) throw Error('Foreign profile');
    mountRecords(
      h.db,
      h.dir,
      h.agent,
      rows.filter((x) => x.task).map((x) => x.record),
    );
    const cards = rows
      .filter((x) => !x.task)
      .map(({ r, record, summary }) => ({
        id: record.id,
        source: record.id,
        kind: 'reported' as const,
        summary,
        subject: record.subject,
        audience: r.audience,
      }));
    installContinuity(
      h.db,
      h.dir,
      h.agent,
      { agent: p.agent, links: p.links, providerApproved: true, cards },
      rows.map((x) => x.record),
    );
    const receipts = checkDestination(h, q, journal, p),
      report = evaluateTransfer(origins, items, receipts);
    const data = {
      agent: q.agent,
      profile: q.profileKey,
      source: q.fingerprint,
      candidate: p.candidate,
      journal: hash(journal),
      plan: hash(p),
      items,
      resolutions: p.resolutions ?? [],
      receipts,
      report,
    };
    const signature = sign(null, Buffer.from(hash(['destination78', data])), key).toString('base64');
    h.db.exec('commit');
    return { ...data, signature };
  } catch (e) {
    h.db.exec('rollback');
    throw e;
  }
}
export type Transfer = ReturnType<typeof materializeReviewed>;
export function verifyTransfer(q: Queue, log: Decision[], receipt: Transfer, key: string, candidate: string, reviewer: string) {
  const { signature, ...data } = receipt;
  if (
    !valid(reviewer) ||
    createPublicKey(key).asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(hash(['destination78', data])), key, Buffer.from(signature, 'base64')) ||
    q.agent !== data.agent ||
    q.profileKey !== data.profile ||
    data.candidate !== candidate ||
    data.source !== q.fingerprint ||
    hash(log) !== data.journal
  )
    throw Error('Unbound transfer');
  const { origins, items } = derive(q, log, data.resolutions, reviewer);
  const report = evaluateTransfer(origins, items, data.receipts);
  if (hash(data.items) !== hash(items) || hash(report) !== hash(data.report)) throw Error('Transfer changed');
  return report;
}
