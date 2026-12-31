// Owner-only per-agent status and safe controls for native reviewed workflows,
// per-agent timer alignment (0–59 s), feed pacing cooldowns, and sealed archive counts.
// Deliberately read-only + Pause/Stop + cadence only: cryptographic enrollment, signing,
// activation, and live delivery remain gated through scripts/preserve.ts.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { strictAgents } from '../agent-boundary.ts';
import { MAIN_ID } from '../companions.ts';
import { HttpError, readJson, send } from '../http.ts';
import { changeProgram, controlVault, reviewState, setTimerCadence, stopWork, timerCadence, type Host } from '../preservation/programs.ts';
import {
  cleanAgentBackupConfig,
  getAgentBackupStatus,
  readAgentBackupState,
  resolveAgentBackupPassphrase,
  writeAgentBackupState,
} from '../preservation/agent-backup.ts';
import { buildMigrationReadiness } from '../preservation/cutover.ts';
import { refreshOperationalReadiness } from '../preservation/evidence.ts';
import {
  readWorkflowProviders,
  syncCompanionProviders,
  writeWorkflowProviders,
  type WorkflowProviderSpec,
} from '../preservation/provisioning.ts';
import { status as agentPreservationStatus } from '../preservation/status710.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

const ID_RE = /^[a-z][a-z0-9_-]{1,39}$/;

export function createWorkflowRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  const requireOwner = () => {
    if (opts.demo || app.demo) throw new HttpError(404, 'Not available in the demo.');
    if (opts.member || app.member || ctx.spaceId !== 'owner') {
      throw new HttpError(403, 'Only the owner of this server can use this.', { ownerOnly: true });
    }
  };

  const host = (): Host => ({ agent: app.companionId ?? MAIN_ID, db: app.store.db, dir: app.dataDir });

  const tableExists = (name: string): boolean =>
    Boolean(app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

  const reviewCounts = () => {
    if (!tableExists('workflow_reviews')) return { total: 0, pending: 0, decided: 0 };
    const total = Number(app.store.db.prepare('SELECT count(*) n FROM workflow_reviews').get()?.n ?? 0);
    const pending = Number(app.store.db.prepare('SELECT count(*) n FROM workflow_reviews WHERE decision IS NULL').get()?.n ?? 0);
    return { total, pending, decided: Math.max(0, total - pending) };
  };

  const pacingWindows = () => {
    if (!tableExists('feed_attempts')) return [];
    const now = app.now().getTime();
    const rows = app.store.db
      .prepare(
        `SELECT a.bucket, a.status, a.failures, a.next, a.spacing
         FROM feed_attempts a
         INNER JOIN (SELECT bucket, MAX(rowid) AS mr FROM feed_attempts GROUP BY bucket) latest
           ON a.bucket = latest.bucket AND a.rowid = latest.mr
         ORDER BY a.next DESC
         LIMIT 20`,
      )
      .all() as { bucket: string; status: number | null; failures: number; next: number; spacing: number }[];
    return rows.map((r) => ({
      bucket: String(r.bucket).slice(0, 12),
      status: r.status === null ? null : Number(r.status),
      failures: Number(r.failures),
      next: Number(r.next),
      spacing: Number(r.spacing),
      activeWait: now < Number(r.next),
    }));
  };

  const view = () => {
    const h = host();
    const vaultReady = existsSync(join(h.dir, 'private-records', 'master.key'));
    let cadenceSecond: number | null = null;
    let jobs: ReturnType<typeof reviewState> = [];
    let vaultError = false;
    if (vaultReady) {
      try {
        cadenceSecond = timerCadence(h);
        jobs = reviewState(h);
      } catch {
        vaultError = true;
      }
    }
    const st = agentPreservationStatus(h, app.persona, app.settings.get());
    const backup = getAgentBackupStatus(h.agent, h.dir);
    const bp = resolveAgentBackupPassphrase(app.vault) ?? undefined;
    try {
      refreshOperationalReadiness(h.db, h.agent, h.dir, app.now());
    } catch {
      /* readiness refresh falls back to persisted/null */
    }
    const readiness = buildMigrationReadiness({
      host: h,
      persona: app.persona,
      settings: app.settings.get(),
      now: app.now(),
      ...(bp ? { passphrase: bp } : {}),
    });
    return {
      agent: h.agent,
      name: app.persona.name,
      strict: strictAgents(),
      vaultReady,
      vaultError,
      cadenceSecond,
      jobs,
      reviews: reviewCounts(),
      pacing: pacingWindows(),
      archives: {
        archived: st.archived,
        reviewedPrivateHistory: st.reviewedPrivateHistory,
        reviewedProjects: st.reviewedProjects,
        identityDocuments: st.identityDocuments,
        reviewedContext: st.reviewedContext,
        serviceGrants: st.serviceGrants,
      },
      backup,
      readiness,
    };
  };

  return async (req, res, method, parts) => {
    const [a, b, c] = parts;
    if (a !== 'workflows') return NEXT;
    if (b === 'agent' && !c && method === 'GET') {
      requireOwner();
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, view());
    }
    if (b === 'readiness' && !c && method === 'GET') {
      requireOwner();
      res.setHeader('cache-control', 'no-store');
      const h = host();
      const bp = resolveAgentBackupPassphrase(app.vault) ?? undefined;
      refreshOperationalReadiness(h.db, h.agent, h.dir, app.now());
      return send(
        res,
        200,
        buildMigrationReadiness({
          host: h,
          persona: app.persona,
          settings: app.settings.get(),
          now: app.now(),
          ...(bp ? { passphrase: bp } : {}),
        }),
      );
    }
    if (b === 'providers' && !c && method === 'GET') {
      requireOwner();
      res.setHeader('cache-control', 'no-store');
      const h = host();
      return send(res, 200, { agent: h.agent, providers: readWorkflowProviders(h.dir) });
    }
    if (b === 'providers' && !c && method === 'PUT') {
      requireOwner();
      const body = (await readJson(req)) as { providers?: WorkflowProviderSpec[] };
      const h = host();
      try {
        if (!Array.isArray(body?.providers)) throw Error('Expected providers array.');
        writeWorkflowProviders(h.dir, body.providers);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      const activeCount = syncCompanionProviders(app);
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, { ok: true, agent: h.agent, activeCount, providers: readWorkflowProviders(h.dir) });
    }
    if (b === 'backup-status' && !c && method === 'GET') {
      requireOwner();
      res.setHeader('cache-control', 'no-store');
      const h = host();
      return send(res, 200, getAgentBackupStatus(h.agent, h.dir));
    }
    if (b === 'backup-config' && !c && method === 'PUT') {
      requireOwner();
      const body = (await readJson(req)) as Record<string, unknown>;
      const h = host();
      const prev = readAgentBackupState(h.dir);
      const nextCfg = cleanAgentBackupConfig(body, prev.config);
      if (nextCfg.scheduledEnabled) {
        // Securely provision a per-agent random passphrase inside this companion's isolated vault (never returned in HTTP output).
        resolveAgentBackupPassphrase(app.vault, { createIfMissing: true });
      }
      const nextScheduledAt = nextCfg.scheduledEnabled
        ? (prev.nextScheduledAt ?? new Date(app.now().getTime() + nextCfg.intervalHours * 3_600_000).toISOString())
        : null;
      writeAgentBackupState(h.dir, { ...prev, config: nextCfg, nextScheduledAt });
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, getAgentBackupStatus(h.agent, h.dir));
    }
    if (b && c === 'resume' && !parts[3] && method === 'POST') {
      requireOwner();
      await readJson(req).catch(() => ({}));
      if (!ID_RE.test(b)) throw new HttpError(400, 'Unknown workflow.');
      const h = host();
      if (!existsSync(join(h.dir, 'private-records', 'master.key'))) throw new HttpError(404, 'No such workflow.');
      try {
        changeProgram(h, b, 'resume', app.now().getTime());
      } catch (err) {
        throw new HttpError(403, (err as Error).message);
      }
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, { ok: true, ...view() });
    }
    if (b === 'cadence' && !c && method === 'PUT') {
      requireOwner();
      const body = (await readJson(req)) as { second?: unknown };
      const raw = body.second;
      const second = raw === null || raw === '' || raw === undefined ? null : Number(raw);
      if (second !== null && (!Number.isInteger(second) || second < 0 || second > 59)) {
        throw new HttpError(400, 'Choose Default polling or a whole second from 0 to 59.');
      }
      const h = host();
      controlVault(h, true);
      setTimerCadence(h, second);
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, view());
    }
    if (b && c === 'pause' && !parts[3] && method === 'POST') {
      requireOwner();
      await readJson(req).catch(() => ({}));
      if (!ID_RE.test(b)) throw new HttpError(400, 'Unknown workflow.');
      const h = host();
      if (!existsSync(join(h.dir, 'private-records', 'master.key'))) throw new HttpError(404, 'No such workflow.');
      const list = reviewState(h);
      const hit = list.find((j) => j.id === b);
      if (!hit) throw new HttpError(404, 'No such workflow.');
      const stopped = stopWork(h, b);
      if (!stopped && hit.state === 'ready') changeProgram(h, b, 'suspend', app.now().getTime());
      res.setHeader('cache-control', 'no-store');
      return send(res, 200, { ok: true, ...view() });
    }
    return NEXT;
  };
}
