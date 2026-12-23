/**
 * 7.18.0 Pillar 7: Adversarial Multi-Companion Engineering War Room.
 *
 * Assigns explicit, non-overlapping engineering roles across 2–4 companions:
 * - Architect: defines interfaces, edge cases, invariants, and verification plan.
 * - Builder: implements inside an isolated git worktree branch (when available), citing exact files & checks.
 * - Ruthless QA / Red-Team Breaker: explicitly tasked with finding bugs, security holes, race conditions,
 *   and missing edge cases — emits a structured verdict (`PASS` or `CHANGES_REQUESTED`).
 * - Fix & Re-Verify Loop: when `CHANGES_REQUESTED`, Builder patches the findings and Breaker re-checks
 *   (up to 2 rounds) before handing the owner a verified diff & Mission Control report.
 *
 * Persisted in `community.db` via `defineSchema('community_war_rooms', 1, ...)`.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { runTurn, type GroupTurn, type TurnOptions } from './chat.ts';
import type { CommunityStore } from './community.ts';
import type { CompanionManager } from './companions.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { GROUP_CHANNEL, groupRooms } from './group.ts';
import type { RoundMember } from './group-round.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import { adultModeOn } from './settings.ts';
import { workspacesBase } from './tools/workspace.ts';
import { createWorkspaceWorktree, formatWorkspaceGitNote, workspaceStatus } from './workspace-git.ts';

const WAR_ROOM_SCHEMA = defineSchema('community_war_rooms', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS war_room_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      title TEXT NOT NULL,
      workspace TEXT NOT NULL,
      worktree_branch TEXT,
      goal TEXT NOT NULL,
      roles_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'running',
      phase TEXT NOT NULL DEFAULT 'architect',
      rounds INTEGER NOT NULL DEFAULT 1,
      verdict TEXT NOT NULL DEFAULT 'PENDING',
      findings_json TEXT NOT NULL DEFAULT '[]',
      transcript_json TEXT NOT NULL DEFAULT '[]',
      diff_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_war_room_runs_created ON war_room_runs(id DESC);
  `);
});

export type WarRoomRole = 'architect' | 'builder' | 'breaker';

export interface WarRoomAssignment {
  companionId: string;
  companionName: string;
  role: WarRoomRole;
}

export interface WarRoomStep {
  round: number;
  role: WarRoomRole;
  speakerId: string;
  speakerName: string;
  content: string;
  createdAt: string;
}

export interface WarRoomRunRecord {
  id: number;
  roomId: string;
  title: string;
  workspace: string;
  worktreeBranch: string | null;
  goal: string;
  roles: WarRoomAssignment[];
  status: 'running' | 'passed' | 'needs_review' | 'failed';
  phase: string;
  rounds: number;
  verdict: 'PENDING' | 'PASS' | 'CHANGES_REQUESTED';
  findings: string[];
  transcript: WarRoomStep[];
  diffSummary: string;
  createdAt: string;
  updatedAt: string;
}

/** Parse structured verdict & findings from the Ruthless QA / Breaker companion's review output. */
export function parseBreakerVerdict(text: string): { verdict: 'PASS' | 'CHANGES_REQUESTED'; findings: string[] } {
  const s = String(text ?? '').trim();
  const explicitFail = /\bVERDICT\s*:\s*CHANGES[_\s-]*REQUESTED\b/i.test(s) || /\bCHANGES[_\s-]*REQUESTED\b/i.test(s);
  const explicitPass = /\bVERDICT\s*:\s*PASS\b/i.test(s);
  const findings: string[] = [];
  for (const line of s.split(/\r?\n/)) {
    const m = /^\s*(?:[-*•]|\d+[.)]|FINDING\s*\d*\s*:)\s*(.+)$/i.exec(line);
    if (!m) continue;
    const item = m[1]!.replace(/\s+/g, ' ').trim();
    if (item.length >= 8 && !/^verdict\s*:/i.test(item)) findings.push(item.slice(0, 260));
    if (findings.length >= 10) break;
  }
  if (explicitFail) return { verdict: 'CHANGES_REQUESTED', findings };
  if (explicitPass) return { verdict: 'PASS', findings };
  // Conservative default: if bullet findings mention bug/fail/hole/missing/broken/race, request changes!
  const hasDefectSignal = findings.some((f) => /\b(bug|broken|fail|missing|race|leak|vuln|crash|error|incorrect|edge case)\b/i.test(f));
  return { verdict: hasDefectSignal ? 'CHANGES_REQUESTED' : 'PASS', findings };
}

/** Assign Architect, Builder, and Ruthless QA / Breaker roles cleanly across 2..N companions. */
export function assignWarRoomRoles(members: Array<{ id: string; name: string }>): WarRoomAssignment[] {
  if (members.length < 2) throw new Error('Adversarial War Room requires at least 2 companions.');
  if (members.length === 2) {
    return [
      { companionId: members[0]!.id, companionName: members[0]!.name, role: 'architect' },
      { companionId: members[1]!.id, companionName: members[1]!.name, role: 'builder' },
      { companionId: members[0]!.id, companionName: members[0]!.name, role: 'breaker' },
    ];
  }
  return [
    { companionId: members[0]!.id, companionName: members[0]!.name, role: 'architect' },
    { companionId: members[1]!.id, companionName: members[1]!.name, role: 'builder' },
    { companionId: members[2]!.id, companionName: members[2]!.name, role: 'breaker' },
  ];
}

export class WarRoomStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, WAR_ROOM_SCHEMA);
  }

  create(input: {
    roomId: string;
    title: string;
    workspace: string;
    worktreeBranch: string | null;
    goal: string;
    roles: WarRoomAssignment[];
    nowIso: string;
  }): WarRoomRunRecord {
    const r = this.#db
      .prepare(
        `INSERT INTO war_room_runs
          (room_id, title, workspace, worktree_branch, goal, roles_json, status, phase, rounds, verdict, findings_json, transcript_json, diff_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', 'architect', 1, 'PENDING', '[]', '[]', '', ?, ?)`,
      )
      .run(
        input.roomId,
        input.title.slice(0, 120),
        input.workspace.slice(0, 64),
        input.worktreeBranch,
        input.goal.slice(0, 4000),
        JSON.stringify(input.roles),
        input.nowIso,
        input.nowIso,
      );
    return this.get(Number(r.lastInsertRowid))!;
  }

  update(
    id: number,
    patch: Partial<Pick<WarRoomRunRecord, 'status' | 'phase' | 'rounds' | 'verdict' | 'findings' | 'transcript' | 'diffSummary'>> & { nowIso: string },
  ): WarRoomRunRecord | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    this.#db
      .prepare(
        `UPDATE war_room_runs
         SET status = ?, phase = ?, rounds = ?, verdict = ?, findings_json = ?, transcript_json = ?, diff_summary = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.phase ?? cur.phase,
        patch.rounds ?? cur.rounds,
        patch.verdict ?? cur.verdict,
        JSON.stringify(patch.findings ?? cur.findings),
        JSON.stringify(patch.transcript ?? cur.transcript),
        patch.diffSummary ?? cur.diffSummary,
        patch.nowIso,
        id,
      );
    return this.get(id);
  }

  get(id: number): WarRoomRunRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM war_room_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.#toRecord(row) : undefined;
  }

  list(limit = 20): WarRoomRunRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM war_room_runs ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.#toRecord(r));
  }

  #toRecord(r: Record<string, unknown>): WarRoomRunRecord {
    const parse = <T>(raw: unknown, fb: T): T => {
      try { return JSON.parse(String(raw ?? '')) as T; } catch { return fb; }
    };
    return {
      id: Number(r.id),
      roomId: String(r.room_id ?? ''),
      title: String(r.title ?? ''),
      workspace: String(r.workspace ?? 'main'),
      worktreeBranch: r.worktree_branch ? String(r.worktree_branch) : null,
      goal: String(r.goal ?? ''),
      roles: parse<WarRoomAssignment[]>(r.roles_json, []),
      status: String(r.status ?? 'running') as WarRoomRunRecord['status'],
      phase: String(r.phase ?? 'architect'),
      rounds: Number(r.rounds ?? 1),
      verdict: String(r.verdict ?? 'PENDING') as WarRoomRunRecord['verdict'],
      findings: parse<string[]>(r.findings_json, []),
      transcript: parse<WarRoomStep[]>(r.transcript_json, []),
      diffSummary: String(r.diff_summary ?? ''),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    };
  }
}

export type WarRoomTurnRunner = (member: RoundMember, role: WarRoomRole, prompt: string, note: string) => Promise<string>;

export async function runAdversarialWarRoom(opts: {
  cm: CompanionManager;
  rootDir: string;
  communityStore: CommunityStore;
  warStore: WarRoomStore;
  goal: string;
  workspace?: string;
  memberIds?: string[];
  maxRounds?: number;
  createWorktree?: boolean;
  runMemberTurn?: WarRoomTurnRunner;
  signal?: AbortSignal;
}): Promise<WarRoomRunRecord> {
  const { cm, rootDir, communityStore, warStore } = opts;
  const mainApp = cm.main.app;
  const goal = opts.goal.replace(/\s+/g, ' ').trim().slice(0, 4000);
  if (!goal) throw new Error('Describe a build goal for the Adversarial War Room.');
  if (detectMinorSexualContent(goal, { owner: true })) throw new Error(MINOR_BLOCK_REPLY);

  const workspace = (opts.workspace ?? 'main').trim() || 'main';
  const ids = opts.memberIds?.length
    ? [...new Set(opts.memberIds)].filter((id) => Boolean(cm.get(id)))
    : cm.all().slice(0, 3).map((c) => c.id);
  if (ids.length < 2) throw new Error('Adversarial War Room requires at least 2 companions.');

  const now = mainApp.now();
  const nowIso = now.toISOString();
  const rs = groupRooms(rootDir);
  const room = rs.create(
    {
      title: `War Room · ${goal.slice(0, 52)}`,
      members: ids,
      turnStyle: 'fits',
      banter: 1,
      private: false,
      roomKind: 'work',
      workspace,
    },
    now,
  );

  const members: RoundMember[] = ids.map((id, i) => {
    const cApp = cm.get(id)!.app;
    const conv = cApp.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id, private: false, workspace, mode: 'coding' });
    return { id, app: cApp, convId: conv.id, speaker: { id, name: cApp.persona.name, color: i } };
  });

  const roles = assignWarRoomRoles(members.map((m) => ({ id: m.id, name: m.speaker.name })));
  const byId = new Map(members.map((m) => [m.id, m]));
  const architect = byId.get(roles.find((r) => r.role === 'architect')!.companionId)!;
  const builder = byId.get(roles.find((r) => r.role === 'builder')!.companionId)!;
  const breaker = byId.get(roles.find((r) => r.role === 'breaker')!.companionId)!;

  let worktreeBranch: string | null = null;
  if (opts.createWorktree !== false) {
    try {
      const wsDir = join(workspacesBase(mainApp), 'workspaces', workspace);
      if (existsSync(wsDir)) {
        const wt = createWorkspaceWorktree(wsDir, `warroom-${room.id.slice(0, 8)}`);
        if (wt.ok) worktreeBranch = wt.branch ?? null;
      }
    } catch { /* non-git workspace is fine */ }
  }

  const record = warStore.create({
    roomId: room.id,
    title: room.title,
    workspace,
    worktreeBranch,
    goal,
    roles,
    nowIso,
  });

  const maxRounds = Math.max(1, Math.min(2, Math.round(opts.maxRounds ?? 2)));
  const ownerName = mainApp.settings.get().ownerName?.trim() || 'the owner';
  const adult = members.every((m) => adultModeOn(m.app.settings.get()));
  const transcript: WarRoomStep[] = [];
  const signal = opts.signal ?? new AbortController().signal;

  const execTurn: WarRoomTurnRunner =
    opts.runMemberTurn ??
    (async (m, _role, prompt, note) => {
      const others = members.filter((x) => x !== m).map((x) => x.speaker.name);
      const group: GroupTurn = {
        ownerTurn: true,
        crisis: false,
        adult,
        others,
        otherIds: members.filter((x) => x !== m).map((x) => x.id),
        approvals: true,
        workRoom: true,
        note,
      };
      const turnOpts: TurnOptions = { group };
      let out = '';
      for await (const ev of runTurn(m.app, m.convId, prompt, signal, turnOpts)) {
        if (ev.type === 'token') out += ev.text;
        else if (ev.type === 'replace') out = ev.text;
      }
      return out.trim();
    });

  try {
    // 1. Architect designs contract & invariants
    const archOut = await execTurn(
      architect,
      'architect',
      `War Room Goal (workspace "${workspace}"${worktreeBranch ? `, branch "${worktreeBranch}"` : ''}): ${goal}\n\nLay out the crisp architecture, exact files, edge cases, and acceptance tests.`,
      `You (${architect.speaker.name}) are the ARCHITECT in an Adversarial Engineering War Room for ${ownerName}. Define a rock-solid spec so ${builder.speaker.name} can implement cleanly and ${breaker.speaker.name} has clear invariants to attack.`,
    );
    transcript.push({ round: 1, role: 'architect', speakerId: architect.id, speakerName: architect.speaker.name, content: archOut.slice(0, 3200), createdAt: mainApp.now().toISOString() });
    warStore.update(record.id, { phase: 'builder', transcript, nowIso: mainApp.now().toISOString() });

    let verdict: 'PASS' | 'CHANGES_REQUESTED' = 'CHANGES_REQUESTED';
    let findings: string[] = [];
    let lastBuild = '';
    let roundsRun = 0;

    for (let round = 1; round <= maxRounds; round++) {
      if (signal.aborted) break;
      roundsRun = round;
      const builderPrompt =
        round === 1
          ? `Implement this War Room goal following ${architect.speaker.name}'s architecture:\nGoal: ${goal}\n\nArchitecture:\n${archOut.slice(0, 2200)}`
          : `Fix ALL findings raised by ${breaker.speaker.name} in Round ${round - 1} and re-verify:\n\nFindings:\n${findings.map((f, i) => `${i + 1}. ${f}`).join('\n')}`;
      warStore.update(record.id, { phase: `builder-r${round}`, rounds: round, transcript, nowIso: mainApp.now().toISOString() });
      lastBuild = await execTurn(
        builder,
        'builder',
        builderPrompt,
        `You (${builder.speaker.name}) are the BUILDER in an Adversarial Engineering War Room for ${ownerName}. Write clean, tested changes, cite exact files and test receipts, and expect ${breaker.speaker.name} to ruthlessly try to break your work.`,
      );
      transcript.push({ round, role: 'builder', speakerId: builder.id, speakerName: builder.speaker.name, content: lastBuild.slice(0, 3200), createdAt: mainApp.now().toISOString() });

      // Ruthless QA / Red-Team Breaker attacks the build!
      warStore.update(record.id, { phase: `breaker-r${round}`, rounds: round, transcript, nowIso: mainApp.now().toISOString() });
      const breakerOut = await execTurn(
        breaker,
        'breaker',
        `Adversarially review and try to break ${builder.speaker.name}'s Round ${round} implementation for: ${goal}\n\nArchitect spec:\n${archOut.slice(0, 1200)}\n\nBuilder report:\n${lastBuild.slice(0, 2000)}\n\nEnd with either "VERDICT: PASS" or "VERDICT: CHANGES_REQUESTED" followed by bullet findings.`,
        `You (${breaker.speaker.name}) are the RUTHLESS QA / RED-TEAM BREAKER. Never rubber-stamp! Actively hunt edge cases, security bugs, race conditions, and missing tests. Only output VERDICT: PASS if the implementation genuinely holds up.`,
      );
      transcript.push({ round, role: 'breaker', speakerId: breaker.id, speakerName: breaker.speaker.name, content: breakerOut.slice(0, 3200), createdAt: mainApp.now().toISOString() });

      const parsed = parseBreakerVerdict(breakerOut);
      verdict = parsed.verdict;
      findings = parsed.findings;
      warStore.update(record.id, { phase: verdict === 'PASS' ? 'done' : `breaker-r${round}`, rounds: round, verdict, findings, transcript, nowIso: mainApp.now().toISOString() });
      if (verdict === 'PASS') break;
    }

    let diffSummary = '';
    try {
      const wsDir = join(workspacesBase(mainApp), 'workspaces', workspace);
      if (existsSync(wsDir)) {
        const git = await workspaceStatus(wsDir);
        diffSummary = git ? formatWorkspaceGitNote(git) : 'Clean workspace (no git diff).';
      }
    } catch { /* optional */ }

    const doneIso = mainApp.now().toISOString();
    const finalStatus = verdict === 'PASS' ? 'passed' : 'needs_review';
    const updated = warStore.update(record.id, {
      status: finalStatus,
      phase: 'done',
      rounds: roundsRun || 1,
      verdict,
      findings,
      transcript,
      diffSummary,
      nowIso: doneIso,
    })!;

    communityStore.addDigest({
      kind: 'warroom',
      title: `War Room (${verdict}): ${goal.slice(0, 64)}`,
      summary: `${roles.map((r) => `${r.companionName} (${r.role})`).join(', ')} · ${roundsRun} round(s)${findings.length ? ` · ${findings.length} finding(s)` : ''}`,
      refId: String(updated.id),
      nowIso: doneIso,
    });

    return updated;
  } catch (err) {
    return warStore.update(record.id, {
      status: 'failed',
      phase: 'failed',
      findings: [err instanceof Error ? err.message : String(err)],
      transcript,
      nowIso: mainApp.now().toISOString(),
    })!;
  }
}
