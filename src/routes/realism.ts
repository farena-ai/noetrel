/**
 * 7.14.0: Per-companion Conversational Realism, Living Story Arcs, Shared Lore, and Voice Barge-In routes.
 * Every endpoint operates strictly on the active companion's own settings and store.db.
 */
import { cleanRealism, realismSettings } from '../conversation-flow.ts';
import type { SocialTier } from '../exclusivity.ts';
import { followThroughOf } from '../follow-through.ts';
import { HttpError, readJson, send } from '../http.ts';
import { livePresenceState, planCandidMoment } from '../living-visuals.ts';
import { narrativeStoreOf, type LoreKind } from '../narrative-memory.ts';
import { turnTraceOf, type TurnTrace } from '../turn-trace.ts';
import { truncateAtSpoken } from '../voice-flow.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

const LORE_KINDS: readonly LoreKind[] = ['joke', 'nickname', 'callback', 'stance'];

export function createRealismRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  const requireWritable = () => {
    if (opts.demo || app.demo) throw new HttpError(403, 'Not available in the demo.');
  };

  return async (req, res, method, parts) => {
    // Voice barge-in truncation: update the interrupted assistant reply to only what the user actually heard.
    if (parts[0] === 'chat' && parts[1] === 'barge-in' && parts.length === 2 && method === 'POST') {
      requireWritable();
      const b = await readJson(req);
      const messageId = Number(b.messageId);
      const spokenChars = Number(b.spokenChars);
      if (!Number.isInteger(messageId) || messageId <= 0) throw new HttpError(400, 'Invalid messageId.');
      if (!Number.isFinite(spokenChars) || spokenChars < 0) throw new HttpError(400, 'Invalid spokenChars.');
      const msg = app.store.messageById(messageId);
      if (!msg || msg.role !== 'assistant') throw new HttpError(404, 'Message not found.');
      const conv = app.store.getConversation(msg.conversationId);
      if (!conv || conv.partner) throw new HttpError(404, 'Conversation not found.');
      const result = truncateAtSpoken(msg.content, spokenChars);
      if (result.truncated) {
        app.store.updateMessageContent(msg.id, result.text);
      }
      send(res, 200, { ok: true, id: msg.id, truncated: result.truncated, content: result.text });
      return;
    }

    const requireOwnerOnly = () => {
      if (opts.demo || app.demo || opts.member || app.member) {
        throw new HttpError(403, 'Only the owner of this server can use this.', { ownerOnly: true });
      }
    };

    // 7.17.0: One-Click "Why Did She Say That?" Turn Inspector (owner-only).
    if (parts[0] === 'messages' && parts[2] === 'trace' && parts.length === 3 && method === 'GET') {
      requireOwnerOnly();
      const id = Number(parts[1]);
      if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid message id.');
      const msg = app.store.messageById(id);
      if (!msg || msg.role !== 'assistant') throw new HttpError(404, 'Message not found.');
      const trace: TurnTrace | null = turnTraceOf(app.store.db).get(msg.id);
      send(res, 200, { messageId: msg.id, trace });
      return;
    }

    // 7.17.0: Pending & recent natural follow-through check-ins (owner-only).
    if (parts[0] === 'followups') {
      requireOwnerOnly();
      const ft = followThroughOf(app.store.db);
      if (parts.length === 1 && method === 'GET') {
        send(res, 200, { pending: ft.list({ status: 'pending', limit: 25 }), recent: ft.list({ status: 'sent', limit: 15 }) });
        return;
      }
      if (parts.length === 2 && method === 'DELETE') {
        const id = Number(parts[1]);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid follow-up id.');
        if (!ft.cancel(id)) throw new HttpError(404, 'Follow-up not found.');
        send(res, 200, { ok: true });
        return;
      }
      return NEXT;
    }

    if (parts[0] !== 'realism') return NEXT;

    if (parts.length === 1 && method === 'GET') {
      send(res, 200, { realism: realismSettings(app), companion: app.persona.name });
      return;
    }

    if (parts.length === 1 && method === 'PUT') {
      requireWritable();
      const b = await readJson(req);
      const cur = realismSettings(app);
      const next = cleanRealism({ ...cur, ...(b.realism && typeof b.realism === 'object' ? (b.realism as Record<string, unknown>) : b) });
      app.settings.update({ realism: next });
      send(res, 200, { realism: next });
      return;
    }

    if (parts[1] === 'presence-state' && parts.length === 2 && method === 'GET') {
      send(res, 200, { presence: livePresenceState(app) });
      return;
    }

    if (parts[1] === 'candid-moment' && parts.length === 2 && method === 'POST') {
      requireOwnerOnly();
      const b = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const tier = (['owner', 'stranger', 'friend', 'flirty', 'romantic', 'intimate'].includes(String(b.tier))
        ? String(b.tier)
        : 'owner') as 'owner' | SocialTier;
      try {
        const plan = planCandidMoment(app, {
          sceneHint: typeof b.sceneHint === 'string' ? b.sceneHint : undefined,
          tier,
          adultChannel: b.adultChannel === true,
        });
        send(res, 200, { plan });
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (parts[1] === 'arcs') {
      const ns = narrativeStoreOf(app.store.db);
      if (parts.length === 2 && method === 'GET') {
        const open = ns.listArcs({ status: 'open', privateConvId: null, limit: 20 });
        const resolved = ns.listArcs({ status: 'resolved', privateConvId: null, limit: 10 });
        send(res, 200, { open, resolved });
        return;
      }
      if (parts.length === 4 && parts[3] === 'resolve' && method === 'POST') {
        requireWritable();
        const id = Number(parts[2]);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid arc id.');
        const arc = ns.resolveArc(id, app.now().toISOString());
        if (!arc) throw new HttpError(404, 'Story arc not found.');
        send(res, 200, { arc });
        return;
      }
      if (parts.length === 3 && method === 'DELETE') {
        requireWritable();
        const id = Number(parts[2]);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid arc id.');
        if (!ns.deleteArc(id)) throw new HttpError(404, 'Story arc not found.');
        send(res, 200, { ok: true });
        return;
      }
      return NEXT;
    }

    if (parts[1] === 'lore') {
      const ns = narrativeStoreOf(app.store.db);
      if (parts.length === 2 && method === 'GET') {
        send(res, 200, { items: ns.listLore({ privateConvId: null, limit: 50 }) });
        return;
      }
      if (parts.length === 2 && method === 'POST') {
        requireWritable();
        const b = await readJson(req);
        const content = typeof b.content === 'string' ? b.content.trim() : '';
        if (!content) throw new HttpError(400, 'Write a short note for this shared callback first.');
        const kind = LORE_KINDS.includes(b.kind as LoreKind) ? (b.kind as LoreKind) : 'callback';
        const triggers = Array.isArray(b.triggers)
          ? b.triggers.map((x: unknown) => String(x)).filter(Boolean)
          : typeof b.triggers === 'string'
            ? b.triggers.split(/[,;\s]+/).filter(Boolean)
            : [];
        const cooldownDays = Number(b.cooldownDays);
        const item = ns.addLore({
          kind,
          content,
          triggers,
          cooldownDays: Number.isFinite(cooldownDays) ? cooldownDays : 7,
          privateConvId: null,
          nowIso: app.now().toISOString(),
        });
        send(res, 201, { item });
        return;
      }
      if (parts.length === 3 && method === 'DELETE') {
        requireWritable();
        const id = Number(parts[2]);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid lore id.');
        if (!ns.deleteLore(id)) throw new HttpError(404, 'Shared lore item not found.');
        send(res, 200, { ok: true });
        return;
      }
      return NEXT;
    }

    return NEXT;
  };
}
