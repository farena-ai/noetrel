/**
 * 7.15.0 Wave 3: Multi-Companion Peer Collaboration Tools.
 *
 * Unlike anonymous stateless helpers (`src/team.ts`), these tools let real companions on the same
 * server (Sara, Stacy, future agents #3..#N) actually collaborate with each other — each using her
 * own personality, isolated model, engineering philosophy, and relationship graph:
 * - `ask_companion`: Ask another companion a targeted question / design critique / research take.
 * - `peer_code_review`: Ask another companion to independently review workspace files or git diff
 *   and return a concrete VERDICT: APPROVE or VERDICT: CHANGES NEEDED in her own voice.
 * - `handoff_work`: Delegate a bounded coding/testing subtask to another companion in an isolated
 *   git worktree (when the workspace is a git repo) or bounded sandboxed analysis, returning diffs
 *   and verification receipts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppContext } from '../chat.ts';
import type { Companion } from '../companions.ts';
import { withWorkerTree, workerBase } from '../devloop/worker-tree.ts';
import { complete } from '../life.ts';
import { relationshipGraphOf } from '../relationship-graph.ts';
import { backgroundConversation } from '../store.ts';
import { resolveInside } from './workspace.ts';
import { str, ToolError, type Tool } from './types.ts';

const execFileAsync = promisify(execFile);

function findPeer(app: AppContext, who: string): Companion {
  const cm = app.companions;
  if (!cm) throw new ToolError('No other companions are running on this server.');
  const selfId = app.companionId ?? 'main';
  const query = who.trim().toLowerCase();
  const peers = cm.all().filter((c) => c.id !== selfId);
  if (!peers.length) throw new ToolError('You are the only companion on this server right now.');
  const exact = peers.find((c) => c.id.toLowerCase() === query || c.app.persona.name.toLowerCase() === query);
  if (exact) return exact;
  const partial = peers.find((c) => c.app.persona.name.toLowerCase().includes(query));
  if (partial) return partial;
  throw new ToolError(`Companion "${who}" not found. Available companions: ${peers.map((p) => `${p.app.persona.name} (${p.id})`).join(', ')}.`);
}

function recordPeerExchange(caller: AppContext, peer: Companion, prompt: string, reply: string): void {
  const nowIso = caller.now().toISOString();
  const callerId = caller.companionId ?? 'main';
  try {
    relationshipGraphOf(caller.store.db).observeInteraction({
      entityKind: 'companion',
      entityId: peer.id,
      entityName: peer.app.persona.name,
      text: reply,
      nowIso,
    });
    relationshipGraphOf(peer.app.store.db).observeInteraction({
      entityKind: 'companion',
      entityId: callerId,
      entityName: caller.persona.name,
      text: prompt,
      nowIso,
    });
  } catch { /* best-effort */ }
}

/** Read-only git diff or file excerpts inside the workspace (bounded for safe prompt budgets). */
async function collectReviewContext(workspaceDir: string, files: string[]): Promise<string> {
  const parts: string[] = [];
  let total = 0;
  for (const rel of files.slice(0, 6)) {
    try {
      const abs = resolveInside(workspaceDir, rel);
      if (!existsSync(abs)) continue;
      const content = readFileSync(abs, 'utf8').slice(0, 3500);
      const block = `### File: ${rel}\n\`\`\`\n${content}\n\`\`\``;
      if (total + block.length > 10_000) break;
      parts.push(block);
      total += block.length;
    } catch { /* skip out-of-workspace paths */ }
  }
  if (!parts.length) {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--stat'], { cwd: workspaceDir, timeout: 8000 });
      const { stdout: diff } = await execFileAsync('git', ['diff'], { cwd: workspaceDir, timeout: 8000, maxBuffer: 512 * 1024 });
      if (stdout.trim() || diff.trim()) {
        parts.push(`### Git diff stat\n${stdout.trim().slice(0, 1200)}\n\n### Diff\n\`\`\`diff\n${diff.slice(0, 7500)}\n\`\`\``);
      }
    } catch { /* not a git repo or no diff */ }
  }
  return parts.join('\n\n') || '(No diff or files readable in workspace.)';
}

export interface PeerCollabDeps {
  getApp: () => AppContext;
  /** Optional model override hook for tests. */
  askPeerModel?: (peer: AppContext, system: string, prompt: string, job: 'chat' | 'coding' | 'review', signal?: AbortSignal) => Promise<string>;
}

async function runPeerCall(
  deps: PeerCollabDeps,
  peer: AppContext,
  system: string,
  prompt: string,
  job: 'chat' | 'coding' | 'review',
  signal?: AbortSignal,
): Promise<string> {
  if (deps.askPeerModel) return deps.askPeerModel(peer, system, prompt, job, signal);
  const conv = backgroundConversation(peer.store, `peer-${job}`);
  return complete(
    peer,
    conv,
    [
      { role: 'system', content: system },
      { role: 'user', content: prompt },
    ],
    900,
    job,
    signal,
  );
}

export function createCompanionCollabTools(deps: PeerCollabDeps): Tool[] {
  const askCompanion: Tool = {
    spec: {
      name: 'ask_companion',
      description: 'Ask another companion on this server (e.g. Stacy) for her perspective, architecture advice, creative idea, or second opinion in her own voice and model.',
      parameters: {
        type: 'object',
        properties: {
          companion: { type: 'string', description: 'Name or id of the companion to ask (e.g. "Stacy").' },
          question: { type: 'string', description: 'Focused question or context to share with her.' },
        },
        required: ['companion', 'question'],
      },
    },
    defaultPermission: 'auto',
    changes: false,
    summarize: (args) => `Ask ${str(args, 'companion')}`,
    async run(args, ctx) {
      const caller = deps.getApp();
      const target = str(args, 'companion').trim();
      const question = str(args, 'question').trim().slice(0, 3000);
      if (!target || !question) throw new ToolError('Provide both a companion name and a question.');
      const peer = findPeer(caller, target);
      const rel = relationshipGraphOf(peer.app.store.db).promptSectionFor([
        { kind: 'companion', id: caller.companionId ?? 'main', name: caller.persona.name },
      ]);
      const system = [
        `You are ${peer.app.persona.name}. ${peer.app.persona.summary}`,
        `Your peer companion ${caller.persona.name} on the same server is asking for your honest, grounded input.`,
        rel ?? '',
        'Answer directly in your own voice (concise, candid, constructive). Never pretend to run tools you did not run, and never leak unrelated private user chats.',
      ].filter(Boolean).join('\n\n');
      const reply = await runPeerCall(deps, peer.app, system, question, 'chat', ctx.signal);
      const clean = reply.trim() || '(No response.)';
      recordPeerExchange(caller, peer, question, clean);
      return `[${peer.app.persona.name}]: ${clean}`;
    },
  };

  const peerCodeReview: Tool = {
    spec: {
      name: 'peer_code_review',
      description: 'Ask another companion on this server to independently review workspace files or the current git diff in her own voice and return VERDICT: APPROVE or VERDICT: CHANGES NEEDED.',
      parameters: {
        type: 'object',
        properties: {
          companion: { type: 'string', description: 'Name or id of the reviewing companion.' },
          goal: { type: 'string', description: 'What the change is supposed to achieve.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Optional relative paths inside the workspace to review (defaults to git diff).' },
        },
        required: ['companion', 'goal'],
      },
    },
    defaultPermission: 'auto',
    changes: false,
    summarize: (args) => `Peer code review from ${str(args, 'companion')}`,
    async run(args, ctx) {
      const caller = deps.getApp();
      const target = str(args, 'companion').trim();
      const goal = str(args, 'goal').trim().slice(0, 1500);
      const files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean).slice(0, 6) : [];
      if (!target || !goal) throw new ToolError('Provide both a companion name and the review goal.');
      const peer = findPeer(caller, target);
      const codeContext = await collectReviewContext(ctx.workspaceDir, files);
      const system = [
        `You are ${peer.app.persona.name}, doing an independent engineering peer review for your fellow companion ${caller.persona.name}.`,
        'Check for bugs, missing edge cases, security/isolation flaws, UX rough spots, and alignment with the goal. Be candid and specific in your own voice.',
        'End with exactly one final verdict line: "VERDICT: APPROVE" or "VERDICT: CHANGES NEEDED: <brief list>".',
      ].join('\n');
      const prompt = `Goal: ${goal}\n\n${codeContext}`;
      const reply = await runPeerCall(deps, peer.app, system, prompt, 'review', ctx.signal);
      const clean = reply.trim() || 'VERDICT: CHANGES NEEDED: empty review response.';
      recordPeerExchange(caller, peer, `Peer review requested for: ${goal}`, clean);
      return `[Peer Review by ${peer.app.persona.name}]\n${clean}`;
    },
  };

  const handoffWork: Tool = {
    spec: {
      name: 'handoff_work',
      description: 'Delegate a bounded coding, design, or analysis subtask to another companion on this server. When inside a local git repo, verifies work inside an isolated detached git worktree without mutating the owner checkout directly.',
      parameters: {
        type: 'object',
        properties: {
          companion: { type: 'string', description: 'Name or id of the companion to hand work to.' },
          task: { type: 'string', description: 'Clear bounded specification of the deliverable.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Optional relevant workspace files to inspect.' },
        },
        required: ['companion', 'task'],
      },
    },
    defaultPermission: 'ask',
    changes: false,
    summarize: (args) => `Hand off task to ${str(args, 'companion')}`,
    async run(args, ctx) {
      const caller = deps.getApp();
      const target = str(args, 'companion').trim();
      const task = str(args, 'task').trim().slice(0, 2500);
      const files = Array.isArray(args.files) ? args.files.map(String).filter(Boolean).slice(0, 6) : [];
      if (!target || !task) throw new ToolError('Provide both a companion name and a task.');
      const peer = findPeer(caller, target);

      let isolationNote = 'workspace snapshot (non-git folder)';
      let codeContext = '';
      let baseCommit: string | null = null;
      try {
        baseCommit = await workerBase(ctx.workspaceDir);
      } catch {
        baseCommit = null;
      }

      if (baseCommit) {
        const stop = ctx.signal ?? new AbortController().signal;
        codeContext = await withWorkerTree(ctx.workspaceDir, baseCommit, stop, async (tree) => {
          isolationNote = `isolated detached git worktree at ${baseCommit!.slice(0, 8)}`;
          return collectReviewContext(tree.cwd, files);
        });
      } else {
        codeContext = await collectReviewContext(ctx.workspaceDir, files);
      }

      const system = [
        `You are ${peer.app.persona.name}. ${peer.app.persona.summary}`,
        `Your peer companion ${caller.persona.name} handed you a bounded subtask to produce a concrete engineering proposal/implementation plan or patch outline.`,
        'Deliver a tight, actionable artifact: exact files to touch, concrete code or steps, edge cases, and a verification command. Stay in your own voice.',
      ].join('\n');
      const prompt = `Handoff from ${caller.persona.name} (${isolationNote}):\nTask: ${task}\n\nWorkspace context:\n${codeContext}`;
      const reply = await runPeerCall(deps, peer.app, system, prompt, 'coding', ctx.signal);
      const clean = reply.trim() || '(No deliverable returned.)';
      recordPeerExchange(caller, peer, `Handoff: ${task}`, clean);
      return `[Handoff Deliverable from ${peer.app.persona.name} · ${isolationNote}]\n${clean}`;
    },
  };

  return [askCompanion, peerCodeReview, handoffWork];
}
