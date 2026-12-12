// 4.6.0 Phase 2.1: Visual Multi-Agent Mission Control Board.
// Tracks active & recent agent/crew runs with current tool/step, elapsed time,
// and live Pause / Steer controls so users can supervise multi-agent work visually.

export type MissionRole = 'architect' | 'coder' | 'tester' | 'reviewer' | 'helper';
export type MissionStatus = 'running' | 'paused' | 'done' | 'failed';

export interface MissionRun {
  id: string;
  title: string;
  role: MissionRole;
  status: MissionStatus;
  step: number;
  currentTool: string | null;
  startedAt: number;
  updatedAt: number;
  steeringNotes: string[];
  workspace?: string | null;
}

const MAX_RUNS = 40;
const runs = new Map<string, MissionRun>();
type MissionListener = (ev: { kind: 'upsert' | 'steer' | 'pause' | 'clear'; run?: MissionRun & { elapsedMs: number }; runs: (MissionRun & { elapsedMs: number })[] }) => void;
const listeners = new Set<MissionListener>();

function emit(kind: 'upsert' | 'steer' | 'pause' | 'clear', run?: MissionRun): void {
  if (!listeners.size) return;
  const now = Date.now();
  const payload = {
    kind,
    ...(run ? { run: { ...run, elapsedMs: Math.max(0, (run.status === 'running' ? now : run.updatedAt) - run.startedAt) } } : {}),
    runs: listMissionRuns(),
  };
  for (const fn of listeners) {
    try {
      fn(payload);
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function subscribeMissionEvents(fn: MissionListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 4.9.0: Drain queued mid-turn steering notes for an active run so chat.ts can inject them into the next step. */
export function consumeSteerNotes(id: string): string[] {
  const r = runs.get(id);
  if (!r || !r.steeringNotes.length) return [];
  const out = r.steeringNotes.splice(0, r.steeringNotes.length);
  r.updatedAt = Date.now();
  emit('steer', r);
  return out;
}

export function isMissionPaused(id: string): boolean {
  return runs.get(id)?.status === 'paused';
}

/** 4.9.0: Mid-turn pause gate — waits cleanly while the run is paused (or until aborted / resumed). */
export async function waitWhilePaused(id: string, signal?: AbortSignal, maxWaitMs = Infinity, parent?: string): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while ((isMissionPaused(id) || (parent && isMissionPaused(parent))) && !signal?.aborted && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 250);
      t.unref?.();
    });
  }
}

export function upsertMissionRun(input: {
  id: string;
  title: string;
  role?: MissionRole;
  status?: MissionStatus;
  step?: number;
  currentTool?: string | null;
  workspace?: string | null;
}): MissionRun {
  const now = Date.now();
  const existing = runs.get(input.id);
  const prev = input.step === 0 && input.status === 'running' ? undefined : existing;
  const next: MissionRun = {
    id: input.id,
    title: input.title.slice(0, 160),
    role: input.role ?? prev?.role ?? 'helper',
    status: input.status ?? prev?.status ?? 'running',
    step: input.step ?? prev?.step ?? 1,
    currentTool: input.currentTool !== undefined ? input.currentTool : (prev?.currentTool ?? null),
    startedAt: prev?.startedAt ?? now,
    updatedAt: now,
    steeringNotes: prev?.steeringNotes ?? [],
    workspace: input.workspace !== undefined ? input.workspace : (prev?.workspace ?? null),
  };
  runs.set(input.id, next);
  if (runs.size > MAX_RUNS) {
    const ordered = [...runs.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    const oldest = ordered.find(r => r.status === 'done' || r.status === 'failed') ?? ordered.find(r => r.status === 'running');
    if (oldest) runs.delete(oldest.id);
  }
  emit('upsert', next);
  return next;
}

export function finishMissionRun(id: string, success: boolean): void {
  const run = runs.get(id);
  if (!run) return;
  run.steeringNotes.length = 0;
  upsertMissionRun({ id, title: run.title, status: success ? 'done' : 'failed', currentTool: null });
}

export function listMissionRuns(): (MissionRun & { elapsedMs: number })[] {
  const now = Date.now();
  return [...runs.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((r) => ({ ...r, elapsedMs: Math.max(0, (r.status === 'running' ? now : r.updatedAt) - r.startedAt) }));
}

export function steerMissionRun(id: string, note: string): MissionRun | null {
  const r = runs.get(id);
  if (!r) return null;
  const clean = note.trim().slice(0, 400);
  if (clean) r.steeringNotes.push(clean);
  if (r.status === 'paused') r.status = 'running';
  r.updatedAt = Date.now();
  emit('steer', r);
  return r;
}

export function pauseMissionRun(id: string): MissionRun | null {
  const r = runs.get(id);
  if (!r) return null;
  r.status = r.status === 'paused' ? 'running' : 'paused';
  r.updatedAt = Date.now();
  emit('pause', r);
  return r;
}

export function clearMissionRuns(): void {
  runs.clear();
  emit('clear');
}
