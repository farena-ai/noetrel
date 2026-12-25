/**
 * 8.4.0 Owner-only HTTP routes for:
 * - Multi-Node Compute Mesh & Local Savings Ledger (`/api/mesh/*`)
 * - Two-Tier Frontier -> Local Factory (`/api/factory/*`)
 * - Overnight Realism Coach & Life Timeline (`/api/coach/*`)
 */
import { communityStore } from '../community.ts';
import { buildComputeMeshSnapshot, resetComputeNode } from '../compute-mesh.ts';
import { HttpError, readJson, send } from '../http.ts';
import { applyRealismRecommendation, distillLifeTimeline, RealismCoachStore, runRealismAudit } from '../realism-coach.ts';
import { resolveTwoTierModels, runTwoTierMission, TwoTierFactoryStore } from '../two-tier-factory.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

export function createMeshRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  return async (req, res, method, parts) => {
    const [head, sub, p2, p3] = parts;
    if (head !== 'mesh' && head !== 'factory' && head !== 'coach') return NEXT;
    if (opts.demo || app.demo || opts.member || app.member) {
      throw new HttpError(403, 'Compute Mesh, Factory, and Realism Coach are only available to the server owner.');
    }
    const cm = opts.companions ?? app.companions;
    const rootDir = app.rootDir ?? app.dataDir;
    const mainApp = cm?.main.app ?? app;

    // 1. Compute Mesh (`/api/mesh/*`)
    if (head === 'mesh') {
      if (sub === 'status' && !p2 && method === 'GET') {
        const snap = await buildComputeMeshSnapshot(mainApp, { probe: true });
        return send(res, 200, snap);
      }
      if (sub === 'probe' && !p2 && method === 'POST') {
        const snap = await buildComputeMeshSnapshot(mainApp, { probe: true, forceProbe: true });
        return send(res, 200, snap);
      }
      if (sub === 'reset' && method === 'POST') {
        resetComputeNode(p2 ? decodeURIComponent(p2) : undefined, rootDir);
        const snap = await buildComputeMeshSnapshot(mainApp, { probe: true, forceProbe: true });
        return send(res, 200, snap);
      }
      return NEXT;
    }

    // 2. Two-Tier Frontier -> Local Factory (`/api/factory/*`)
    if (head === 'factory') {
      const cStore = communityStore(rootDir);
      const factoryStore = new TwoTierFactoryStore(cStore.db);
      if (sub === 'plan' && !p2 && method === 'GET') {
        return send(res, 200, resolveTwoTierModels(mainApp.settings.get()));
      }
      if (sub === 'missions' && !p2 && method === 'GET') {
        return send(res, 200, {
          plan: resolveTwoTierModels(mainApp.settings.get()),
          missions: factoryStore.list(20),
        });
      }
      if (sub === 'missions' && !p2 && method === 'POST') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const body = (await readJson(req)) as { title?: string; workspace?: string; goal?: string };
        const mission = await runTwoTierMission(cm, factoryStore, {
          title: String(body.title ?? ''),
          workspace: String(body.workspace ?? ''),
          goal: String(body.goal ?? ''),
        });
        return send(res, 200, { mission });
      }
      if (sub === 'missions' && p2 && !p3 && method === 'GET') {
        const m = factoryStore.get(Number(p2));
        if (!m) throw new HttpError(404, 'Mission not found.');
        return send(res, 200, { mission: m });
      }
      if (sub === 'missions' && p2 && p3 === 'approve' && method === 'POST') {
        const updated = factoryStore.update(Number(p2), { status: 'approved', approvedAt: mainApp.now().toISOString() }, mainApp.now().toISOString());
        if (!updated) throw new HttpError(404, 'Mission not found.');
        return send(res, 200, { mission: updated });
      }
      return NEXT;
    }

    // 3. Overnight Realism Coach & Life Timeline (`/api/coach/*`)
    if (head === 'coach') {
      const coachStore = new RealismCoachStore(mainApp.store.db);
      if (sub === 'status' && !p2 && method === 'GET') {
        return send(res, 200, {
          latest: coachStore.latestAudit() ?? null,
          history: coachStore.listAudits(8),
          timeline: coachStore.listTimeline(30),
        });
      }
      if (sub === 'run' && !p2 && method === 'POST') {
        const body = (await readJson(req).catch(() => ({}))) as { lookbackDays?: number };
        const audit = runRealismAudit(mainApp, coachStore, { lookbackDays: Number(body.lookbackDays) || 7 });
        return send(res, 200, { audit });
      }
      if (sub === 'apply' && !p2 && method === 'POST') {
        const body = (await readJson(req)) as { auditId?: number; recommendationId?: string };
        const resApply = applyRealismRecommendation(mainApp, coachStore, Number(body.auditId), String(body.recommendationId ?? ''));
        return send(res, 200, resApply);
      }
      if (sub === 'timeline' && !p2 && method === 'GET') {
        return send(res, 200, { entries: coachStore.listTimeline(40) });
      }
      if (sub === 'timeline' && !p2 && method === 'POST') {
        const cStore = communityStore(rootDir);
        const resDistill = distillLifeTimeline(mainApp, coachStore, cStore);
        return send(res, 200, resDistill);
      }
      return NEXT;
    }

    return NEXT;
  };
}
