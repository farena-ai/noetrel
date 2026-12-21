/**
 * 7.15.0 Wave 4: Living Community, Blinded Council, Inner Mind & Glass House REST/SSE Routes.
 * Strictly owner-only (refused on demo & household member spaces).
 */
import {
  buildGlassHousePulse,
  cleanCommunitySettings,
  communitySettingsOf,
  communityStore,
  makeCommunityModelRunner,
  runAutonomousHangout,
} from '../community.ts';
import { runBlindedCouncil } from '../council.ts';
import { HttpError, readJson, SECURITY_HEADERS, send } from '../http.ts';
import { innerMindOf } from '../inner-mind.ts';
import { relationshipGraphOf } from '../relationship-graph.ts';
import { runCuriosityFollowThrough, runSleepConsolidation } from '../sleep-consolidation.ts';
import { savePersona } from '../studio.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

export function createCommunityRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  return async (req, res, method, parts) => {
    if (parts[0] !== 'community') return NEXT;
    const cm = opts.companions ?? app.companions;
    if (opts.demo || app.demo || opts.member || app.member || !cm) {
      throw new HttpError(403, 'The Companion Community is only available to the server owner.');
    }
    const rootDir = app.rootDir ?? app.dataDir;
    const store = communityStore(rootDir);
    const mainApp = cm.main.app;
    const [, sub, p2, p3, p4] = parts;

    // 1. Live Glass House Pulse (Relationship Web, Drives, Budget, Digest)
    if (sub === 'pulse' && !p2 && method === 'GET') {
      return send(res, 200, buildGlassHousePulse(cm, store));
    }

    // 2. Community Settings & Dedicated Model Guardrails
    if (sub === 'settings' && !p2) {
      if (method === 'GET') {
        const s = mainApp.settings.get();
        const cfg = communitySettingsOf(s);
        const companions = cm.all().map((c) => ({
          id: c.id,
          name: c.app.persona.name,
          companionOn: c.app.settings.get().companion?.on !== false,
          optedIn: c.app.settings.get().communityOptIn !== false,
        }));
        const providers = (s.providers ?? []).map((p) => ({
          id: p.id,
          label: p.label,
          local: p.local === true,
          defaultModel: p.defaultModel ?? '',
        }));
        return send(res, 200, { settings: cfg, companions, providers });
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        const cur = communitySettingsOf(mainApp.settings.get());
        const patch = body.settings && typeof body.settings === 'object' ? body.settings : body;
        const next = cleanCommunitySettings(patch, cur);
        mainApp.settings.update({ community: next });
        if (body.optIn && typeof body.optIn === 'object') {
          for (const [cid, val] of Object.entries(body.optIn as Record<string, unknown>)) {
            const comp = cm.get(cid);
            if (comp && typeof val === 'boolean') {
              comp.app.settings.update({ communityOptIn: val });
            }
          }
        }
        return send(res, 200, {
          settings: next,
          companions: cm.all().map((c) => ({
            id: c.id,
            name: c.app.persona.name,
            companionOn: c.app.settings.get().companion?.on !== false,
            optedIn: c.app.settings.get().communityOptIn !== false,
          })),
        });
      }
    }

    // 3. Autonomous Between-Us Hangouts
    if (sub === 'hangouts') {
      if (!p2 && method === 'GET') {
        const list = store.listHangouts(30).map((h) => ({
          ...h,
          members: h.memberIds.map((id) => ({ id, name: cm.get(id)?.app.persona.name ?? id })),
        }));
        return send(res, 200, { hangouts: list });
      }
      if (p2 === 'run' && !p3 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const cfg = communitySettingsOf(mainApp.settings.get());
        const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String) : undefined;
        const kind = body.kind === 'dm' || body.kind === 'arrival' ? body.kind : undefined;
        const topic = typeof body.topic === 'string' ? body.topic : undefined;
        const dontSpoil = body.dontSpoil === true;
        const resRun = await runAutonomousHangout({
          cm,
          store,
          cfg,
          ...(memberIds?.length ? { memberIds } : {}),
          ...(kind ? { kind } : {}),
          ...(topic ? { topic } : {}),
          dontSpoil,
          bypassBudgetCheck: body.ignoreCap === true,
        });
        if (!resRun.ran) throw new HttpError(400, resRun.reason ?? 'Could not run hangout.');
        return send(res, 201, resRun);
      }
      if (p2 && !p3 && method === 'GET') {
        const id = Number(p2);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid hangout id.');
        const hangout = store.getHangout(id);
        if (!hangout) throw new HttpError(404, 'Hangout not found.');
        const q = new URL(req.url ?? '/', 'http://x').searchParams;
        const reveal = q.get('reveal') === '1';
        const messages = hangout.dontSpoil && !reveal ? [] : store.messagesOf(id);
        return send(res, 200, {
          hangout: { ...hangout, members: hangout.memberIds.map((mid) => ({ id: mid, name: cm.get(mid)?.app.persona.name ?? mid })) },
          messages,
          spoilerShielded: hangout.dontSpoil && !reveal,
        });
      }
    }

    // 4. House Noticeboard
    if (sub === 'board') {
      if (!p2 && method === 'GET') return send(res, 200, { items: store.listBoard(40) });
      if (!p2 && method === 'POST') {
        const body = await readJson(req);
        const title = String(body.title ?? '').trim();
        const text = String(body.body ?? '').trim();
        if (!title || !text) throw new HttpError(400, 'Title and body are required.');
        const ownerName = mainApp.settings.get().ownerName?.trim() || 'Owner';
        const item = store.addBoardItem({
          kind: (['note', 'decision', 'poll', 'plan'].includes(String(body.kind)) ? String(body.kind) : 'note') as 'note' | 'decision' | 'poll' | 'plan',
          authorId: typeof body.authorId === 'string' ? body.authorId : 'owner',
          authorName: typeof body.authorName === 'string' && body.authorName.trim() ? body.authorName.trim() : ownerName,
          title,
          body: text,
          nowIso: mainApp.now().toISOString(),
        });
        store.addDigest({ kind: 'board', title: `Board: ${item.title}`, summary: item.body.slice(0, 180), refId: String(item.id), nowIso: mainApp.now().toISOString() });
        return send(res, 201, { item });
      }
      const bid = Number(p2);
      if (Number.isInteger(bid) && bid > 0) {
        if (p3 === 'vote' && method === 'POST') {
          const body = await readJson(req);
          const voter = String(body.voter ?? mainApp.settings.get().ownerName ?? 'Owner').trim();
          const vote = String(body.vote ?? '').trim();
          if (!vote) throw new HttpError(400, 'Vote value required.');
          const item = store.voteBoard(bid, voter, vote);
          if (!item) throw new HttpError(404, 'Board item not found.');
          return send(res, 200, { item });
        }
        if (p3 === 'close' && method === 'POST') {
          const item = store.closeBoardItem(bid);
          if (!item) throw new HttpError(404, 'Board item not found.');
          return send(res, 200, { item });
        }
        if (!p3 && method === 'DELETE') {
          if (!store.deleteBoardItem(bid)) throw new HttpError(404, 'Board item not found.');
          return send(res, 200, { ok: true });
        }
      }
    }

    // 5. Sandbox Side Projects
    if (sub === 'projects') {
      if (!p2 && method === 'GET') return send(res, 200, { projects: store.listProjects(30) });
      if (p2 && p3 === 'files' && method === 'GET') {
        const proj = store.getProject(p2);
        if (!proj) throw new HttpError(404, 'Community project not found.');
        return send(res, 200, { project: proj, files: store.listProjectFiles(proj.slug) });
      }
      if (!p2 && method === 'POST') {
        const body = await readJson(req);
        const title = String(body.title ?? '').trim();
        if (!title) throw new HttpError(400, 'Project title required.');
        const proj = store.upsertProject({
          title,
          description: String(body.description ?? '').trim(),
          authors: Array.isArray(body.authors) ? body.authors.map(String) : [mainApp.settings.get().ownerName?.trim() || 'Owner'],
          ...(body.file && typeof body.file === 'object' ? { file: { name: String((body.file as Record<string, unknown>).name ?? 'notes.md'), content: String((body.file as Record<string, unknown>).content ?? '') } } : {}),
          nowIso: mainApp.now().toISOString(),
        });
        return send(res, 201, { project: proj });
      }
    }

    // 6. Blinded Council (History & Live SSE Deliberation)
    if (sub === 'councils' && !p2 && method === 'GET') {
      return send(res, 200, { councils: store.listCouncils(20) });
    }
    if (sub === 'council' && !p2 && method === 'POST') {
      const body = await readJson(req);
      const question = String(body.question ?? '').replace(/\s+/g, ' ').trim();
      if (!question) throw new HttpError(400, 'Ask a question for the Council to deliberate on.');
      const ids = Array.isArray(body.memberIds) && body.memberIds.length ? body.memberIds.map(String) : cm.all().map((c) => c.id);
      const members = ids.map((id) => cm.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
      if (members.length < 2) throw new HttpError(400, 'The Blinded Council needs at least 2 companions.');
      const rounds = Math.max(1, Math.min(2, Math.round(Number(body.rounds ?? 1) || 1)));

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive', ...SECURITY_HEADERS });
      const write = (chunk: string) => {
        if (!res.destroyed && !res.writableEnded) res.write(chunk);
      };
      const controller = new AbortController();
      req.on('close', () => controller.abort());
      try {
        const gen = runBlindedCouncil({ question, companions: members, rounds, signal: controller.signal });
        let verdict;
        for (;;) {
          const step = await gen.next();
          if (step.done) {
            verdict = step.value;
            break;
          }
          write(`event: ${step.value.type}\ndata: ${JSON.stringify(step.value)}\n\n`);
        }
        if (verdict) {
          const saved = store.saveCouncil(verdict);
          store.addDigest({
            kind: 'council',
            title: `Council: ${question.slice(0, 80)}`,
            summary: verdict.consensus.slice(0, 220),
            refId: String(saved.id),
            nowIso: mainApp.now().toISOString(),
          });
          write(`event: council_saved\ndata: ${JSON.stringify({ id: saved.id })}\n\n`);
        }
      } catch (err) {
        write(`event: error\ndata: ${JSON.stringify({ message: (err as Error).message })}\n\n`);
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    // 7. Per-Companion Inner Mind, Stances, Secrets & Persona Evolution Snapshots
    if (sub === 'mind' && p2) {
      const target = cm.get(p2);
      if (!target) throw new HttpError(404, 'Companion not found.');
      const mind = innerMindOf(target.app.store.db);
      const graph = relationshipGraphOf(target.app.store.db);
      const now = target.app.now();
      const nowIso = now.toISOString();

      if (!p3 && method === 'GET') {
        return send(res, 200, {
          companion: { id: target.id, name: target.app.persona.name },
          drives: mind.drives(now),
          thoughts: mind.recentThoughts({ privateConvId: null, limit: 30 }),
          stances: mind.listStances(40),
          edges: graph.listEdges(),
          secrets: graph.listSecrets({ activeOnly: false, limit: 30 }),
          snapshots: mind.listSnapshots(20),
        });
      }
      if (p3 === 'sleep' && !p4 && method === 'POST') {
        const cfg = communitySettingsOf(mainApp.settings.get());
        const { runner } = makeCommunityModelRunner(target.app, cfg);
        const result = await runSleepConsolidation(target.app, { force: true, runModel: runner });
        return send(res, 200, { result });
      }
      if (p3 === 'curiosity' && !p4 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        if (typeof body.text === 'string' && body.text.trim()) {
          const thought = mind.addThought({ kind: 'curiosity', text: body.text.trim(), topic: typeof body.topic === 'string' ? body.topic : null, nowIso });
          return send(res, 201, { thought });
        }
        const cfg = communitySettingsOf(mainApp.settings.get());
        const { runner } = makeCommunityModelRunner(target.app, cfg);
        const result = await runCuriosityFollowThrough(target.app, { allowWeb: cfg.allowWebCuriosity, runModel: runner });
        return send(res, 200, { result });
      }
      if (p3 === 'stances') {
        if (!p4 && method === 'POST') {
          const body = await readJson(req);
          const topic = String(body.topic ?? '').trim();
          const stance = String(body.stance ?? '').trim();
          if (!topic || !stance) throw new HttpError(400, 'Topic and stance are required.');
          const item = mind.upsertStance({ topic, stance, origin: 'owner-seeded', why: typeof body.why === 'string' ? body.why : 'added in Mind view', nowIso });
          return send(res, 201, { stance: item });
        }
        if (p4 && method === 'DELETE') {
          const sid = Number(p4);
          if (!Number.isInteger(sid) || !mind.deleteStance(sid)) throw new HttpError(404, 'Stance not found.');
          return send(res, 200, { ok: true });
        }
      }
      if (p3 === 'secrets') {
        if (!p4 && method === 'POST') {
          const body = await readJson(req);
          const topic = String(body.topic ?? '').trim();
          const summary = String(body.summary ?? topic).trim();
          if (!topic) throw new HttpError(400, 'Secret topic required.');
          const keepFrom = Array.isArray(body.keepFrom) ? body.keepFrom.map(String) : typeof body.keepFrom === 'string' && body.keepFrom.trim() ? body.keepFrom.split(/[,;]+/).map((s) => s.trim()).filter(Boolean) : ['*'];
          const item = graph.addSecret({ topic, summary, confidedBy: mainApp.settings.get().ownerName?.trim() || 'Owner', keepFrom, nowIso });
          return send(res, 201, { secret: item });
        }
        const sid = Number(p4);
        if (Number.isInteger(sid) && sid > 0) {
          if (parts[5] === 'reveal' && method === 'POST') {
            const item = graph.revealSecret(sid, nowIso);
            if (!item) throw new HttpError(404, 'Secret not found.');
            return send(res, 200, { secret: item });
          }
          if (!parts[5] && method === 'DELETE') {
            if (!graph.deleteSecret(sid)) throw new HttpError(404, 'Secret not found.');
            return send(res, 200, { ok: true });
          }
        }
      }
      if (p3 === 'snapshots') {
        if (!p4 && method === 'POST') {
          const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
          const label = String(body.label ?? '').trim() || `Manual · ${nowIso.slice(0, 10)}`;
          const snap = mind.createSnapshot({
            label,
            traits: (target.app.persona.traits ?? {}) as Record<string, unknown>,
            quirks: (target.app.persona.speech ?? []).slice(0, 8),
            nowIso,
          });
          return send(res, 201, { snapshot: snap });
        }
        const sid = Number(p4);
        if (Number.isInteger(sid) && sid > 0 && parts[5] === 'restore' && method === 'POST') {
          const snap = mind.getSnapshot(sid);
          if (!snap) throw new HttpError(404, 'Snapshot not found.');
          savePersona(target.app, { ...target.app.persona, traits: { ...(target.app.persona.traits ?? {}), ...(snap.traits as Record<string, unknown>) } as typeof target.app.persona.traits });
          return send(res, 200, { ok: true, restored: snap });
        }
      }
    }

    return NEXT;
  };
}
