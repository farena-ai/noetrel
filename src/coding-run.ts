// 6.8.0: Coding-run intelligence & extracted turn-end helpers (keeps src/chat.ts leaner).
// - WorkingSetTracker: tracks recently read & edited files during a coding turn so multi-step
//   runs stay focused on the active files.
// - LoopBreaker: detects 2 consecutive identical normalized failure signatures on checks/edits
//   and injects a root-cause reflection nudge (complementing Escalation's 3-try model handover).
// - codingEndChecks / takeOverChain: extracted cleanly from src/chat.ts.
import { recovery } from './engineering.ts';
import { readFileSync } from 'node:fs';
import { resolveChain, type AppContext, type ChatEvent, type ModelChoice } from './chat.ts';
import type { WorkingSetInput } from './coding-context.ts';
import { preciseSettings } from './diagnostics.ts';
import { TEST_RUN, type DoneGate } from './done-gate.ts';
import { BUILD_RUN } from './escalate.ts';
import { en, fill } from './i18n.ts';
import { isCloudModelName } from './model-names.ts';
import { projectCommands } from './projectknow.ts';
import type { Provider } from './providers/types.ts';
import type { Receipt } from './receipts.ts';
import { isBugFix } from './repro-criteria.ts';
import { strongReviewSet, testsInCopy } from './review-tools.ts';
import { takeOverNote, type SpecReview } from './spec-review.ts';
import type { Conversation } from './store.ts';
import { editPaths } from './tools/multi-edit.ts';
import type { SandboxInfo } from './tools/sandbox.ts';
import { resolveInside } from './tools/workspace.ts';
import { errorLine, normalizeCommand, stepFailed } from './triggers.ts';
import { workCriteriaOf } from './work-plan.ts';

/** Tracks files read and modified during a coding turn (most recent last). */
export class WorkingSetTracker {
  readonly #edited: string[] = [];
  readonly #read: string[] = [];
  #seen = 0;

  observe(receipts: readonly Receipt[]): void {
    for (; this.#seen < receipts.length; this.#seen++) {
      const r = receipts[this.#seen]!;
      if (r.status !== 'ok') continue;
      if (r.name === 'read_file' && typeof r.args.path === 'string' && r.args.path) {
        this.#push(this.#read, r.args.path);
      } else if (r.name === 'write_file' || r.name === 'edit_file' || r.name === 'multi_edit' || r.name === 'apply_patch') {
        const paths = editPaths(r.args);
        for (const p of paths) this.#push(this.#edited, p);
      }
    }
  }

  #push(list: string[], path: string): void {
    const norm = path.replaceAll('\\', '/').trim();
    if (!norm) return;
    const at = list.indexOf(norm);
    if (at >= 0) list.splice(at, 1);
    list.push(norm);
    if (list.length > 16) list.shift();
  }

  snapshot(): WorkingSetInput {
    return { edited: [...this.#edited], read: [...this.#read] };
  }

  summaryLine(): string | undefined {
    if (!this.#edited.length && !this.#read.length) return undefined;
    const parts: string[] = [];
    if (this.#edited.length) parts.push(`modified: ${this.#edited.slice(-6).join(', ')}`);
    const onlyRead = this.#read.filter((p) => !this.#edited.includes(p)).slice(-4);
    if (onlyRead.length) parts.push(`inspected: ${onlyRead.join(', ')}`);
    return parts.length ? `[Active coding working set: ${parts.join(' · ')}]` : undefined;
  }
}

/** Normalizes a failure output line so line numbers/temp dirs/durations don't hide identical repeats. */
export function normalizeFailureSignature(raw: string): string {
  return raw
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/(?:tmp|var|home|Users)\/[^\s'"]+/g, '<path>')
    .replace(/:\d+:\d+/g, ':L:C')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<t>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 140);
}

/**
 * Early 2-failure root-cause reflection detector. Fires at most once per unique failure signature
 * (and clears when the check passes) so models step back and re-diagnose instead of looping.
 */
export class LoopBreaker {
  readonly #counts = new Map<string, { count: number; label: string; quote: string }>();
  readonly #nudged = new Set<string>();
  #seen = 0;

  observe(receipts: readonly Receipt[], ownerName: string): string | undefined {
    let triggered: { key: string; label: string; quote: string } | undefined;
    for (; this.#seen < receipts.length; this.#seen++) {
      const r = receipts[this.#seen]!;
      if (r.status === 'denied') continue;
      if (r.name === 'shell') {
        const cmd = String(r.args.command ?? '').replace(/\s+/g, ' ').trim();
        if (!cmd || (!TEST_RUN.test(cmd) && !BUILD_RUN.test(cmd))) continue;
        const base = `shell:${normalizeCommand(cmd)}`;
        if (!stepFailed('shell', r.status, r.output)) {
          for (const k of [...this.#counts.keys()]) if (k.startsWith(`${base}|`)) this.#counts.delete(k);
          for (const k of [...this.#nudged]) if (k.startsWith(`${base}|`)) this.#nudged.delete(k);
          continue;
        }
        const quote = (errorLine(r.output)?.line ?? r.output.slice(0, 160)).trim();
        const key = `${base}|${normalizeFailureSignature(quote)}`;
        const next = (this.#counts.get(key)?.count ?? 0) + 1;
        this.#counts.set(key, { count: next, label: cmd.slice(0, 80), quote: quote.slice(0, 180) });
        if (next === 2 && !this.#nudged.has(key)) {
          this.#nudged.add(key);
          triggered = { key, label: cmd.slice(0, 80), quote: quote.slice(0, 180) };
        }
      } else if ((r.name === 'edit_file' || r.name === 'write_file') && r.status === 'error') {
        const path = typeof r.args.path === 'string' ? r.args.path : 'file';
        const quote = r.output.replace(/\s+/g, ' ').trim().slice(0, 180);
        const key = `edit:${path}|${normalizeFailureSignature(quote)}`;
        const next = (this.#counts.get(key)?.count ?? 0) + 1;
        this.#counts.set(key, { count: next, label: `${r.name}(${path})`, quote });
        if (next === 2 && !this.#nudged.has(key)) {
          this.#nudged.add(key);
          triggered = { key, label: `${r.name}(${path})`, quote };
        }
      } else if ((r.name === 'edit_file' || r.name === 'write_file') && r.status === 'ok') {
        const path = typeof r.args.path === 'string' ? r.args.path : '';
        if (path) {
          for (const k of [...this.#counts.keys()]) if (k.startsWith(`edit:${path}|`)) this.#counts.delete(k);
          for (const k of [...this.#nudged]) if (k.startsWith(`edit:${path}|`)) this.#nudged.delete(k);
        }
      }
    }
    if (!triggered) return undefined;
    return `[Note from the app, not from ${ownerName}: Loop check — "${triggered.label}" failed twice in a row with the same error${triggered.quote ? ` (${triggered.quote})` : ''}. ${recovery(triggered.quote)} Pause before making another edit: re-read the exact failing file lines and assertion, question your current assumption, and test a genuinely different root-cause hypothesis.]`;
  }
}

const isLocalChoice = (c: ModelChoice): boolean => Boolean(c.provider.config.local) && !isCloudModelName(c.model);

/**
 * T55 / T57 / T59 / T60: the checks at the end of a coding turn: the done gate (run the tests
 * after the last edit) and, once the tests pass (or there are none), the review of the change
 * against the request. Each gives her one more step with a note from the app.
 */
export async function codingEndChecks(
  app: AppContext,
  conv: Conversation,
  o: { doneGate?: DoneGate; specReview?: SpecReview; receipts: Receipt[]; reply: string; text: string; ownerWord: string; wsDir: string; canStep: boolean; goalOrLoop: boolean; hasShell: boolean; current: { providerId: string; model: string }; sandbox: SandboxInfo; signal: AbortSignal },
): Promise<{ note?: string; notice?: ChatEvent; takeOver?: ModelChoice } | undefined> {
  let quiet: () => { notice: ChatEvent } | undefined = () => undefined;
  if (o.doneGate) {
    let testCommand: string | undefined;
    try {
      testCommand = projectCommands(o.wsDir).test;
    } catch {
      /* no facts: only her own earlier test runs count */
    }
    const pc = preciseSettings(app).checks;
    const t137 = { bugFix: pc.reproFirst && isBugFix(o.text), ...(pc.criteria ? { criteria: workCriteriaOf(conv.id) } : {}) };
    const gate = o.doneGate.note({ receipts: o.receipts, reply: o.reply, ...(testCommand ? { testCommand } : {}), ownerText: o.text, ownerName: o.ownerWord, canStep: o.canStep, goalOrLoop: o.goalOrLoop, hasShell: o.hasShell, ...t137 });
    if (gate) return { note: gate };
    const gateNow = o.doneGate;
    quiet = () => {
      const n = gateNow.closing({ receipts: o.receipts, ...(testCommand ? { testCommand } : {}), bugFix: t137.bugFix });
      return n ? { notice: n } : undefined;
    };
  }
  if (!o.specReview || o.specReview.done) return quiet();
  let route: ModelChoice[] = [];
  try {
    route = resolveChain(app, { ...conv, providerId: null, model: null }, 'review');
  } catch {
    /* no review model: no review */
  }
  const readNow = (p: string): string | undefined => {
    try {
      return readFileSync(resolveInside(o.wsDir, p), 'utf8');
    } catch {
      return undefined;
    }
  };
  const checks = preciseSettings(app).checks;
  const strongMode = !checks.review && strongReviewSet(app);
  if (strongMode && route[0] && route[0].provider.config.id === o.current.providerId && route[0].model === o.current.model) return quiet();
  const tools = checks.reviewTools || strongMode ? { workspaceDir: o.wsDir, sandbox: o.sandbox, signal: o.signal, ...(o.hasShell ? { runTests: testsInCopy(app.sandboxGate, o.sandbox, o.wsDir) } : {}) } : undefined;
  const found = await o.specReview.run(app, conv, { request: o.text, receipts: o.receipts, ownerName: o.ownerWord, route, readNow, canStep: o.canStep, goalOrLoop: o.goalOrLoop, ...(tools ? { tools } : {}) });
  if (!found) return quiet();
  const usable = conv.private ? route.filter((c) => isLocalChoice(c)) : route;
  const strong = checks.reviewFinish || strongMode ? usable.find((c) => !(c.provider.config.id === o.current.providerId && c.model === o.current.model)) : undefined;
  const key = strong ? en('{model} reviewed the change, found {n} point(s), and takes over to fix them.') : en('{model} reviewed the change against your request and found {n} point(s) to check.');
  const params = { model: strong ? strong.model : found.reviewer, n: found.issues.length };
  return { note: strong ? takeOverNote(found.issues, o.ownerWord) : found.note, notice: { type: 'notice', kind: 'lookup', text: fill(key, params), key, params }, ...(strong ? { takeOver: strong } : {}) };
}

/** T57: the rest of the turn runs on the Review model; if it fails, the turn's own models are next. */
export function takeOverChain(chain: ModelChoice[], ci: number, to: ModelChoice): { provider: Provider; model: string; chain: ModelChoice[]; ci: number } {
  const rest = chain.slice(ci).filter((c) => !(c.provider.config.id === to.provider.config.id && c.model === to.model));
  return { provider: to.provider, model: to.model, chain: [to, ...rest], ci: 0 };
}
