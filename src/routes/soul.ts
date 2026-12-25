/**
 * 8.5.0 Owner-only HTTP routes for:
 * - Portable Soul Identity Genome & Per-Model Calibration (`/api/soul/*`)
 * - Live Desk / Gaming Co-Presence 2.0 (`/api/desk-copilot/*`)
 * - Autonomous House 2.0 Circadian Momentum & Shared Activities (`/api/house-momentum/*`)
 */
import { communityStore } from '../community.ts';
import { CAR_CALL_MODE_NOTE, DESK_COPILOT_PROFILES, isDeskProfileId, processDeskCopilotFrame } from '../desk-copilot.ts';
import { HouseMomentumStore, runSharedActivity } from '../house-momentum.ts';
import { HttpError, readJson, send } from '../http.ts';
import { calibrateModelSoul, exportSoulBundle, importSoulBundle, PortableSoulStore } from '../portable-soul.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

export function createSoulRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  return async (req, res, method, parts) => {
    const [head, sub, p2] = parts;
    if (head !== 'soul' && head !== 'desk-copilot' && head !== 'house-momentum') return NEXT;
    if (opts.demo || app.demo || opts.member || app.member) {
      throw new HttpError(403, 'Portable Soul, Desk Co-Pilot, and House Momentum are only available to the server owner.');
    }
    const cm = opts.companions ?? app.companions;
    const rootDir = app.rootDir ?? app.dataDir;
    const mainApp = cm?.main.app ?? app;

    // 1. Portable Soul (`/api/soul/*`)
    if (head === 'soul') {
      const targetComp = (cid?: string) => (cid && cm ? cm.get(cid)?.app : undefined) ?? app;
      if (sub === 'status' && !p2 && method === 'GET') {
        const u = new URL(req.url ?? '/', 'http://localhost');
        const target = targetComp(u.searchParams.get('companion') ?? undefined);
        const sStore = new PortableSoulStore(target.store.db);
        return send(res, 200, {
          companionId: target.companionId ?? 'main',
          companionName: target.persona.name,
          genome: sStore.getGenome(target.persona.name, target.now().toISOString()),
          adapters: sStore.listAdapters(),
          callModeNote: CAR_CALL_MODE_NOTE,
        });
      }
      if (sub === 'genome' && !p2 && method === 'PUT') {
        const body = (await readJson(req)) as { companionId?: string; targetCasualWords?: number; lowercaseBias?: number; emojiDensity?: number; warmthStyle?: string; tabooPhrases?: string[]; signatureNotes?: string };
        const target = targetComp(body.companionId);
        const sStore = new PortableSoulStore(target.store.db);
        const genome = sStore.saveGenome(body, target.persona.name, target.now().toISOString());
        return send(res, 200, { genome });
      }
      if (sub === 'calibrate' && !p2 && method === 'POST') {
        const body = (await readJson(req)) as { companionId?: string; providerId?: string; model?: string };
        const target = targetComp(body.companionId);
        const s = target.settings.get();
        const providerId = String(body.providerId || s.companionModel?.providerId || s.routes?.chat?.providerId || s.defaultProviderId || '').trim();
        const model = String(body.model || s.companionModel?.model || s.routes?.chat?.model || s.defaultModel || '').trim();
        if (!providerId || !model) throw new HttpError(400, 'Choose a provider and model to calibrate.');
        const sStore = new PortableSoulStore(target.store.db);
        const adapter = await calibrateModelSoul(target, sStore, { providerId, model });
        return send(res, 200, { adapter });
      }
      if (sub === 'export' && !p2 && method === 'GET') {
        const u = new URL(req.url ?? '/', 'http://localhost');
        const target = targetComp(u.searchParams.get('companion') ?? undefined);
        const sStore = new PortableSoulStore(target.store.db);
        return send(res, 200, exportSoulBundle(target, sStore));
      }
      if (sub === 'import' && !p2 && method === 'POST') {
        const body = (await readJson(req)) as { companionId?: string; bundle?: unknown };
        const target = targetComp(body.companionId);
        const sStore = new PortableSoulStore(target.store.db);
        const imported = importSoulBundle(target, sStore, body.bundle ?? body);
        return send(res, 200, imported);
      }
      return NEXT;
    }

    // 2. Live Desk / Gaming Co-Presence 2.0 (`/api/desk-copilot/*`)
    if (head === 'desk-copilot') {
      if (sub === 'profiles' && !p2 && method === 'GET') {
        return send(res, 200, { profiles: Object.values(DESK_COPILOT_PROFILES) });
      }
      if (sub === 'frame' && !p2 && method === 'POST') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const body = (await readJson(req)) as {
          sessionId?: string;
          profile?: string;
          title?: string;
          memberIds?: string[];
          imageBase64?: string;
          mime?: string;
          force?: boolean;
        };
        const profile = isDeskProfileId(body.profile) ? body.profile : 'gaming';
        const resFrame = await processDeskCopilotFrame(cm, {
          sessionId: String(body.sessionId || 'desk-main').slice(0, 64),
          profile,
          title: body.title,
          memberIds: Array.isArray(body.memberIds) && body.memberIds.length ? body.memberIds.map(String) : ['main'],
          imageBase64: String(body.imageBase64 || ''),
          mime: body.mime,
          force: Boolean(body.force),
        });
        return send(res, 200, resFrame);
      }
      return NEXT;
    }

    // 3. Autonomous House 2.0 Circadian Momentum & Shared Activities (`/api/house-momentum/*`)
    if (head === 'house-momentum') {
      const cStore = communityStore(rootDir);
      const mStore = new HouseMomentumStore(cStore.db);
      if (sub === 'status' && !p2 && method === 'GET') {
        const tz = mainApp.settings.get().timeZone;
        const now = mainApp.now();
        const list = (cm ? cm.all() : [{ id: mainApp.companionId ?? 'main', app: mainApp }]).map((c) =>
          mStore.getCircadianState(c.id, c.app.persona.name, now, tz),
        );
        return send(res, 200, { companions: list, activities: mStore.listActivities(12) });
      }
      if (sub === 'activity' && !p2 && method === 'POST') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const body = (await readJson(req)) as { kind?: string; title?: string; promptText?: string; memberIds?: string[] };
        const kind = (['video', 'article', 'game', 'debate'] as const).includes(body.kind as never)
          ? (body.kind as 'video' | 'article' | 'game' | 'debate')
          : 'debate';
        const activity = await runSharedActivity(cm, mStore, {
          kind,
          title: String(body.title ?? ''),
          promptText: String(body.promptText ?? ''),
          memberIds: Array.isArray(body.memberIds) ? body.memberIds.map(String) : undefined,
        });
        return send(res, 200, { activity });
      }
      return NEXT;
    }

    return NEXT;
  };
}
