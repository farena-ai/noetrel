/**
 * 7.18.0 Pillar 8: Ambient Real-World Presence & Hardware / Stream Deck Trigger Routes.
 *
 * - Owner-authenticated routes:
 *   GET    /api/ambient/state      (current state, proactive hold check, recent events, hardware snippets, tokens)
 *   PUT    /api/ambient/settings   (update holdInFocus / holdInGaming / greetOnReturn)
 *   POST   /api/ambient/tokens     (issue a scoped Stream Deck / Shortcuts trigger token; shown once)
 *   DELETE /api/ambient/tokens/:id (revoke a token)
 *   POST   /api/ambient/trigger    (execute any ambient action from the web UI or owner API)
 * - Scoped token route (pre-auth via `publicRoutes`):
 *   POST   /api/ambient/trigger    with header `X-Ambient-Token: ntr_amb_...` (constant-time SHA-256 check)
 *
 * Strictly refused on demo and household member spaces (403).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AMBIENT_ACTIONS,
  AMBIENT_ACTIVITIES,
  AmbientPresenceStore,
  buildHardwareSnippets,
  isAmbientAction,
  isAmbientActivity,
  shouldHoldProactiveForAmbient,
} from '../ambient-presence.ts';
import { communityStore } from '../community.ts';
import { generateHousePodcast, HousePodcastStore } from '../house-podcast.ts';
import { HttpError, readJson, send } from '../http.ts';
import { en } from '../i18n.ts';
import { privateLocalOn } from '../net-guard.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from '../safety.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

export function createAmbientRoutes(ctx: RouteCtx): RouteHandler & {
  publicRoutes: RouteHandler;
} {
  const { app, opts } = ctx;

  const requireOwner = () => {
    if (opts.demo || app.demo || opts.member || app.member) {
      throw new HttpError(403, 'Ambient Presence and hardware triggers are only available to the server owner.', { ownerOnly: true });
    }
  };

  const getStore = () => {
    const rootDir = app.rootDir ?? app.dataDir;
    const cStore = communityStore(rootDir);
    return { rootDir, cStore, amb: new AmbientPresenceStore(cStore.db) };
  };

  const runTrigger = async (body: Record<string, unknown>, sourceFallback: string): Promise<Record<string, unknown>> => {
    const { rootDir, cStore, amb } = getStore();
    const nowIso = app.now().toISOString();
    const rawAction = String(body.action ?? 'set_activity').trim();
    if (!isAmbientAction(rawAction)) {
      throw new HttpError(400, en('Unknown ambient action.'));
    }
    const source = String(body.source ?? sourceFallback).replace(/\s+/g, ' ').trim().slice(0, 48) || sourceFallback;
    const note = String(body.note ?? body.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (note && detectMinorSexualContent(note, { owner: true })) {
      throw new HttpError(400, MINOR_BLOCK_REPLY);
    }

    if (rawAction === 'set_activity') {
      const act = body.activity;
      if (!isAmbientActivity(act)) {
        throw new HttpError(400, en('Choose a valid ambient activity.'));
      }
      const { state, returnedFromAway } = amb.setActivity({ activity: act, source, note, nowIso });
      const hold = shouldHoldProactiveForAmbient(state, app.now().getTime());
      const result = returnedFromAway
        ? `Activity -> ${act} (welcome back from away!)`
        : hold.hold
          ? `Activity -> ${act} (non-urgent check-ins paused)`
          : `Activity -> ${act}`;
      amb.recordEvent({ action: rawAction, source, detail: note || act, result, nowIso });
      return { ok: true, action: rawAction, state, returnedFromAway, proactiveHold: hold, result };
    }

    if (rawAction === 'toggle_private_local') {
      if (!app.privateLocal) throw new HttpError(400, 'Private local switch is unavailable here.');
      const cur = privateLocalOn();
      const target = typeof body.on === 'boolean' ? body.on : !cur;
      const next = app.privateLocal.set(target);
      const result = next.on ? 'Private Local mode turned ON (zero external traffic).' : 'Private Local mode turned OFF.';
      amb.recordEvent({ action: rawAction, source, detail: String(target), result, nowIso });
      return { ok: true, action: rawAction, privateLocal: next, result };
    }

    if (rawAction === 'morning_podcast') {
      const cm = opts.companions ?? app.companions;
      if (!cm || cm.all().length < 2) {
        throw new HttpError(400, 'Morning House Podcast requires at least 2 companions.');
      }
      const pStore = new HousePodcastStore(cStore.db, rootDir);
      const gen = await generateHousePodcast({
        cm,
        communityStore: cStore,
        podcastStore: pStore,
        ...(note ? { topic: note } : {}),
      });
      const result = `Generated "${gen.podcast.title}" (${gen.podcast.script.length} turns).`;
      amb.recordEvent({ action: rawAction, source, detail: note, result, nowIso });
      return { ok: true, action: rawAction, podcast: gen.podcast, audioWarning: gen.audioWarning ?? null, result };
    }

    if (rawAction === 'summon_voice' || rawAction === 'director_whisper' || rawAction === 'quick_nudge') {
      const result =
        rawAction === 'summon_voice'
          ? 'Voice summon signal logged — open voice mode or type /voice join in Discord.'
          : rawAction === 'director_whisper'
            ? `Director whisper queued: ${note || '(empty)'}`
            : `Quick check-in signal recorded${note ? `: ${note}` : ''}.`;
      amb.recordEvent({ action: rawAction, source, detail: note, result, nowIso });
      return { ok: true, action: rawAction, detail: note, result };
    }

    throw new HttpError(400, 'Unsupported action.');
  };

  const publicRoutes: RouteHandler = async (req: IncomingMessage, res: ServerResponse, method: string, parts: string[]) => {
    if (parts[0] !== 'ambient' || parts[1] !== 'trigger' || parts.length !== 2 || method !== 'POST') return NEXT;
    const rawToken = String(req.headers['x-ambient-token'] ?? '').trim();
    if (!rawToken) return NEXT;
    if (opts.demo || app.demo || opts.member || app.member) {
      throw new HttpError(403, 'Ambient triggers are not available here.');
    }
    const { amb } = getStore();
    const verified = amb.verifyToken(rawToken, app.now().toISOString());
    if (!verified) throw new HttpError(401, 'Invalid ambient hardware trigger token.');
    const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
    const out = await runTrigger(body, `token:${verified.label}`);
    send(res, 200, out);
  };

  const handler = (async (req, res, method, parts) => {
    if (parts[0] !== 'ambient') return NEXT;
    requireOwner();
    const [, sub, p2] = parts;
    const { amb } = getStore();
    const nowIso = app.now().toISOString();

    if (sub === 'state' && !p2 && method === 'GET') {
      const state = amb.getState(nowIso);
      const hold = shouldHoldProactiveForAmbient(state, app.now().getTime());
      const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
      const host = req.headers.host || '127.0.0.1:7860';
      const baseUrl = `${proto}://${host}`;
      return send(res, 200, {
        state,
        proactiveHold: hold,
        activities: AMBIENT_ACTIVITIES,
        actions: AMBIENT_ACTIONS,
        events: amb.recentEvents(20),
        tokens: amb.listTokens(),
        snippets: buildHardwareSnippets(baseUrl),
        privateLocal: privateLocalOn(),
      });
    }

    if (sub === 'settings' && !p2 && method === 'PUT') {
      const body = await readJson(req);
      const state = amb.updateSettings({
        ...(typeof body.holdInFocus === 'boolean' ? { holdInFocus: body.holdInFocus } : {}),
        ...(typeof body.holdInGaming === 'boolean' ? { holdInGaming: body.holdInGaming } : {}),
        ...(typeof body.greetOnReturn === 'boolean' ? { greetOnReturn: body.greetOnReturn } : {}),
        nowIso,
      });
      return send(res, 200, { state, proactiveHold: shouldHoldProactiveForAmbient(state, app.now().getTime()) });
    }

    if (sub === 'tokens') {
      if (!p2 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const created = amb.issueToken(String(body.label ?? 'Stream Deck'), nowIso);
        return send(res, 201, created);
      }
      if (p2 && method === 'DELETE') {
        const id = Number(p2);
        if (!Number.isInteger(id) || id <= 0 || !amb.revokeToken(id)) {
          throw new HttpError(404, 'Trigger token not found.');
        }
        return send(res, 200, { ok: true });
      }
    }

    if (sub === 'trigger' && !p2 && method === 'POST') {
      const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const out = await runTrigger(body, 'owner-web');
      return send(res, 200, out);
    }

    return NEXT;
  }) as RouteHandler & { publicRoutes: RouteHandler };

  handler.publicRoutes = publicRoutes;
  return handler;
}
