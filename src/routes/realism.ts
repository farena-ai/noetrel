/**
 * 7.14.0: Per-companion Conversational Realism, Living Story Arcs, Shared Lore, and Voice Barge-In routes.
 * Every endpoint operates strictly on the active companion's own settings and store.db.
 */
import { cleanRealism, realismSettings } from '../conversation-flow.ts';
import { HttpError, readJson, send } from '../http.ts';
import { narrativeStoreOf, type LoreKind } from '../narrative-memory.ts';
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
