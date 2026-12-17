import { createHash } from 'node:crypto';
import type { AppContext } from './chat.ts';
import type { StoredMessage } from './store.ts';
import { codingEvidence } from './coding-evidence.ts';
import type { ToolStep } from './runs.ts';
import { classify } from './report-ranking.ts';
import { sensitiveNote } from './bridges/keepup.ts';
import { detectMinorSexualContent, detectCrisis } from './safety.ts';

const related = [
  ['automobile','vehicle','car','truck'], ['concert','gig','show'], ['trip','travel','vacation','holiday'],
  ['paint','palette','color','colour','shade'], ['cover','artwork','jacket'], ['puppy','dog'], ['kitten','cat'],
  ['choice','chose','choose','chosen','picked','decided','decision','pick'], ['film','movie'],
  ['appointment','visit'], ['audition','tryout'], ['wedding','marriage'], ['birthday','birthdayparty'],
];
const families = new Map(related.flatMap(a => a.map(w => [w, a] as const)));
const words = (s: string) => s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
export function expandTopics(terms: string[]) {
  return [...new Set([...terms, ...terms.flatMap(t => families.get(t) ?? [])])].slice(0, 16);
}
export function matchesTopic(text: string, term: string) {
  const own = new Set(words(text));
  return (families.get(term) ?? [term]).some(word => own.has(word));
}

// Overrides are separate from the immutable dialogue. An edit, deletion or
// withdrawal of the source invalidates the override, including on rollback.
function ready(app: AppContext) {
  return !!app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='episode_changes'").get();
}
export function revision(row: StoredMessage) {
  return createHash('sha256').update(JSON.stringify([row.id, row.conversationId, row.content, row.createdAt])).digest('hex');
}
export function correctReport(app: AppContext, row: StoredMessage, content: string) {
  const db = app.store.db;
  if (!/\b(i|my|our|we)\b/i.test(content) || content.length > 240 || detectMinorSexualContent(content) || detectCrisis(content) || sensitiveNote(content)) return false;
  db.exec("CREATE TABLE IF NOT EXISTS episode_changes(message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, correction TEXT NOT NULL); " +
    "CREATE TRIGGER IF NOT EXISTS episode_source_edit AFTER UPDATE OF content,meta ON messages WHEN OLD.content<>NEW.content OR CASE WHEN json_valid(NEW.meta) THEN json_extract(NEW.meta,'$.forgotten') IS NOT NULL ELSE NEW.meta IS NOT NULL END BEGIN DELETE FROM episode_changes WHERE message_id=OLD.id; END; " +
    "CREATE TRIGGER IF NOT EXISTS episode_source_delete AFTER DELETE ON messages BEGIN DELETE FROM episode_changes WHERE message_id=OLD.id; END;");
  db.prepare('INSERT OR REPLACE INTO episode_changes VALUES (?,?)').run(row.id, app.redactor.redact(content));
  return true;
}
export function revisions(app: AppContext, rows: StoredMessage[]): StoredMessage[] {
  if (!rows.length || !ready(app)) return rows;
  const changes = app.store.db.prepare('SELECT message_id, correction FROM episode_changes WHERE message_id IN (' + rows.map(() => '?').join(',') + ')').all(...rows.map(m => m.id));
  const byId = new Map(changes.map(c => [Number(c.message_id), String(c.correction)]));
  return rows.map(m => byId.has(m.id) ? { ...m, content: byId.get(m.id)!, meta: { ...m.meta, correctedReport: true } } : m);
}

export function outcome(app: AppContext, source: StoredMessage) {
  if (!app.runs || source.meta?.correctedReport) return;
  const db = app.store.db;
  const run = db.prepare("SELECT id FROM runs WHERE conversation_id=? AND user_message_id=? AND kind='turn' AND branched_from_step IS NULL AND parent_run_id IS NULL AND status='ok' ORDER BY id DESC LIMIT 1").get(source.conversationId, source.id);
  if (!run) return;
  const steps = db.prepare("SELECT CASE WHEN length(tool_calls)<65536 THEN tool_calls END AS tools FROM run_steps WHERE run_id=? AND tool_calls IS NOT NULL ORDER BY idx LIMIT 13").all(run.id);
  if (!steps.length || steps.length > 12 || steps.some(s => !s.tools)) return;
  try {
    const actions = steps.flatMap(s => JSON.parse(String(s.tools)) as ToolStep[]);
    const test = codingEvidence(actions);
    const receipts = actions.filter(a => ['write_file','edit_file','apply_patch','make_document','remind','send_message','calendar_add','shell'].includes(a.name) &&
      ['ok','denied','error'].includes(a.status)).slice(-5).map(a => {
        const available = app.tools?.enabled(app.settings.get().toolPermissions).some(t => t.spec.name === a.name);
        return { tool: a.name, status: a.status, performed: a.status === 'ok',
          currentPermission: available ? app.tools.permission(a.name, app.settings.get().toolPermissions) : 'unavailable' };
      });
    return receipts.length || test ? { receipts, test } : undefined;
  } catch { return; }
}

export function eventInfo(app: AppContext, m: StoredMessage) {
  return { revision: revision(m), channel: app.store.getConversation(m.conversationId)?.channel,
    kind: classify(m.content).kind, corrected: m.meta?.correctedReport === true, outcome: outcome(app, m) };
}

/** The completed run binds an owner request and this companion's response.
 * Never infer a speaker from adjacency, a display name or the text itself. */
export function pairedReply(app: AppContext, source: StoredMessage) {
  if (!app.runs || source.meta?.correctedReport) return;
  const run = app.store.db.prepare("SELECT id, reply_message_id FROM runs WHERE conversation_id=? AND user_message_id=? AND kind='turn' AND branched_from_step IS NULL AND parent_run_id IS NULL AND status='ok' ORDER BY id DESC LIMIT 1").get(source.conversationId, source.id);
  if (!run?.reply_message_id) return;
  const row = app.store.messageById(Number(run.reply_message_id));
  if (!row || row.role !== 'assistant' || row.conversationId !== source.conversationId || row.id <= source.id ||
      row.meta?.runId !== run.id || Date.parse(row.createdAt) > app.now().getTime() ||
      ['forgotten','guest','groupFrom','importedFrom','outside','blocked','interrupted','skipped','health','replay','toolCalls','untrusted','scene','externalApp'].some(k => Object.hasOwn(row.meta ?? {}, k)) ||
      !row.content.trim() || row.content.length > 1200 || sensitiveNote(row.content) || detectCrisis(row.content) || detectMinorSexualContent(row.content)) return;
  return app.redactor.redact(row.content.slice(0, 280));
}
