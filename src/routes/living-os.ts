/**
 * 9.0.0 Owner-only HTTP routes (`/api/living-os/*`) + Signed Peer Federation Endpoint (`/msg/v1/federation/envelope`):
 * - Subconscious Loop & Live Glass Brain (`/api/living-os/subconscious`, `/tick`, `/config`, `/follow-up/:id`, `/glass-brain`)
 * - Genesis Self-Forging Personal Apps (`/api/living-os/genesis`, `/forge`, `/:id/approve`, `/:id/mutate`, `/:id/srcdoc`, `/:id/kv`, `/:id`)
 * - Live Desk Presence State (`/api/living-os/presence`)
 * - Spatial Memory Palace & Counterfactual Time Machine (`/api/living-os/palace`, `/palace/fork`)
 * - Zero-Trust Ed25519 Federated Houses (`/api/living-os/federation`, `/invite`, `/pair`, `/peers/:id/revoke`, `/rooms/:id/messages`, `/rooms/:id/send`)
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AmbientPresenceStore } from '../ambient-presence.ts';
import { communityStore } from '../community.ts';
import { buildComputeMeshSnapshot } from '../compute-mesh.ts';
import { FederationStore } from '../federation.ts';
import { buildSandboxedSrcdoc, GenesisAppStore } from '../genesis-apps.ts';
import { HouseMomentumStore } from '../house-momentum.ts';
import { HttpError, readJson, send } from '../http.ts';
import { buildMemoryPalaceGraph, type PalaceNodeKind, preparePalaceFork } from '../memory-palace.ts';
import { privateLocalOn } from '../net-guard.ts';
import { runSubconsciousTick, SubconsciousStore, type ThoughtCategory } from '../subconscious.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

/**
 * Unauthenticated peer-to-peer signed federation endpoint (`/msg/v1/federation/envelope`).
 * Security is enforced strictly by pinned Ed25519 signature + ±5m replay window + UNIQUE nonce +
 * Private Local kill-switch + minor-safety gate.
 */
export async function handleFederationPeer(
  ctx: RouteCtx,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  if (pathname !== '/msg/v1/federation/envelope' || req.method !== 'POST') {
    throw new HttpError(404, 'Not found');
  }
  const rootDir = ctx.app.rootDir ?? ctx.app.dataDir;
  const cStore = communityStore(rootDir);
  const fStore = new FederationStore(cStore.db);
  const body = await readJson(req);
  try {
    const msg = fStore.receiveEnvelope(body, ctx.app.now().getTime());
    send(res, 200, { ok: true, id: msg.id, roomId: msg.roomId });
  } catch (err) {
    const message = (err as Error).message;
    const code = /Private Local/i.test(message) ? 503 : /signature|Unknown|revoked|Replay|window/i.test(message) ? 403 : 400;
    throw new HttpError(code, message);
  }
}

export function createLivingOsRoutes(ctx: RouteCtx): RouteHandler {
  const { app, opts } = ctx;

  return async (req, res, method, parts) => {
    const [head, section, p2, p3] = parts;
    if (head !== 'living-os') return NEXT;
    if (opts.demo || app.demo || opts.member || app.member) {
      throw new HttpError(403, 'Living OS controls are only available to the server owner.');
    }

    const cm = opts.companions ?? app.companions;
    const mainApp = cm?.main.app ?? app;
    const rootDir = app.rootDir ?? app.dataDir;
    const cStore = communityStore(rootDir);
    const subStore = new SubconsciousStore(cStore.db);
    const ambStore = new AmbientPresenceStore(cStore.db);
    const momStore = new HouseMomentumStore(cStore.db);
    const genStore = new GenesisAppStore(mainApp.store.db);
    const fedStore = new FederationStore(cStore.db);
    const nowIso = mainApp.now().toISOString();

    // 1. Live Glass Brain & Subconscious
    if (section === 'glass-brain' && !p2 && method === 'GET') {
      const tz = mainApp.settings.get().timeZone;
      const now = mainApp.now();
      const comps = (cm ? cm.all() : [{ id: mainApp.companionId ?? 'main', app: mainApp }]).map((c) =>
        momStore.getCircadianState(c.id, c.app.persona.name, now, tz),
      );
      const mesh = await buildComputeMeshSnapshot(mainApp, { probe: false });
      return send(res, 200, {
        now: nowIso,
        privateLocal: privateLocalOn(),
        ambient: ambStore.getState(nowIso),
        config: subStore.getConfig(nowIso),
        thoughts: subStore.listThoughts(20),
        companions: comps,
        mesh: {
          warmNodeCount: mesh.warmNodeCount,
          nodes: mesh.nodes.map((n) => ({
            providerId: n.providerId,
            label: n.label,
            tier: n.tier,
            reachable: n.reachable,
            warmModels: n.warmModels,
            inFlight: n.inFlight,
          })),
          savings: mesh.savings,
        },
      });
    }

    if (section === 'subconscious') {
      if (p2 === 'config' && !p3 && method === 'PUT') {
        const body = (await readJson(req)) as {
          enabled?: boolean;
          salienceThreshold?: number;
          cooldownMin?: number;
          respectAmbientHold?: boolean;
        };
        return send(res, 200, { config: subStore.updateConfig(body, nowIso) });
      }
      if (p2 === 'tick' && !p3 && method === 'POST') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const body = (await readJson(req)) as { companionId?: string; hint?: string; forcedSalience?: number; category?: ThoughtCategory };
        const result = runSubconsciousTick(cm, subStore, ambStore, momStore, body);
        return send(res, 200, result);
      }
      if (p2 === 'follow-up' && p3 && method === 'POST') {
        const id = Number(p3);
        if (!Number.isFinite(id)) throw new HttpError(400, 'Invalid thought id.');
        return send(res, 200, { ok: subStore.markFollowedUp(id) });
      }
      return NEXT;
    }

    // 2. Genesis Self-Forging Live Personal Apps
    if (section === 'genesis') {
      if (!p2 && method === 'GET') {
        return send(res, 200, { apps: genStore.listApps() });
      }
      if (p2 === 'forge' && !p3 && method === 'POST') {
        const body = (await readJson(req)) as { title?: string; description?: string; icon?: string; htmlSource?: string };
        const forged = genStore.forgeApp({
          title: String(body.title ?? ''),
          description: body.description,
          icon: body.icon,
          htmlSource: body.htmlSource,
          nowIso,
        });
        return send(res, 201, { app: forged });
      }
      if (p2 && p3 === 'approve' && method === 'POST') {
        const body = (await readJson(req)) as { pinned?: boolean };
        const updated = genStore.approveApp(p2, { pinned: body.pinned ?? true, nowIso });
        return send(res, 200, { app: updated });
      }
      if (p2 && p3 === 'mutate' && method === 'POST') {
        const body = (await readJson(req)) as { instruction?: string; htmlSource?: string };
        const updated = genStore.mutateApp(p2, String(body.instruction ?? ''), { htmlSource: body.htmlSource, nowIso });
        return send(res, 200, { app: updated });
      }
      if (p2 && p3 === 'srcdoc' && method === 'GET') {
        const found = genStore.getApp(p2);
        if (!found) throw new HttpError(404, 'Genesis app not found.');
        if (!found.approved) throw new HttpError(403, 'Approve this Genesis app before running it.');
        return send(res, 200, { id: found.id, title: found.title, version: found.version, srcdoc: buildSandboxedSrcdoc(found) });
      }
      if (p2 && p3 === 'kv' && method === 'GET') {
        const u = new URL(req.url ?? '/', 'http://localhost');
        const key = u.searchParams.get('key') ?? '';
        return send(res, 200, { value: genStore.getKv(p2, key) });
      }
      if (p2 && p3 === 'kv' && method === 'PUT') {
        const body = (await readJson(req)) as { key?: string; value?: unknown };
        genStore.setKv(p2, String(body.key ?? ''), body.value, nowIso);
        return send(res, 200, { ok: true });
      }
      if (p2 && !p3 && method === 'DELETE') {
        return send(res, 200, { deleted: genStore.deleteApp(p2) });
      }
      return NEXT;
    }

    // 3. Live Animated Desk Presence Window State
    if (section === 'presence' && !p2 && method === 'GET') {
      const tz = mainApp.settings.get().timeZone;
      const now = mainApp.now();
      const circ = momStore.getCircadianState(mainApp.companionId ?? 'main', mainApp.persona.name, now, tz);
      const latestThought = subStore.listThoughts(1)[0] ?? null;
      return send(res, 200, {
        companionId: mainApp.companionId ?? 'main',
        companionName: mainApp.persona.name,
        circadian: circ,
        ambient: ambStore.getState(nowIso),
        latestThought,
        privateLocal: privateLocalOn(),
      });
    }

    // 4. Spatial Memory Palace & Counterfactual Time Machine
    if (section === 'palace') {
      if (!p2 && method === 'GET') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const u = new URL(req.url ?? '/', 'http://localhost');
        const filter = (u.searchParams.get('filter') ?? 'all') as PalaceNodeKind | 'all';
        return send(res, 200, buildMemoryPalaceGraph(cm, cStore, { filter }));
      }
      if (p2 === 'fork' && !p3 && method === 'POST') {
        if (!cm) throw new HttpError(400, 'Companion manager not available.');
        const body = (await readJson(req)) as { nodeId?: string; whatIf?: string };
        const graph = buildMemoryPalaceGraph(cm, cStore, { filter: 'all', limit: 30 });
        const node = graph.nodes.find((n) => n.id === body.nodeId);
        if (!node) throw new HttpError(404, 'Memory Palace node not found.');
        return send(res, 200, { fork: preparePalaceFork(node, String(body.whatIf ?? '')) });
      }
      return NEXT;
    }

    // 5. Zero-Trust Ed25519 Federated Companion Mesh
    if (section === 'federation') {
      if (!p2 && method === 'GET') {
        const id = fedStore.getIdentity(`${mainApp.persona.name}'s House`, nowIso);
        return send(res, 200, {
          identity: id,
          privateLocal: privateLocalOn(),
          peers: fedStore.listPeers(),
          rooms: fedStore.listRooms(),
        });
      }
      if (p2 === 'invite' && !p3 && method === 'POST') {
        const body = (await readJson(req)) as { endpointUrl?: string; houseName?: string; ttlHours?: number };
        const host = req.headers.host ? `https://${req.headers.host}` : 'http://127.0.0.1:7860';
        const invite = fedStore.createInviteBundle(body.endpointUrl || host, {
          houseName: body.houseName || `${mainApp.persona.name}'s House`,
          ttlHours: body.ttlHours,
          nowMs: mainApp.now().getTime(),
        });
        return send(res, 200, { invite });
      }
      if (p2 === 'pair' && !p3 && method === 'POST') {
        const body = (await readJson(req)) as { invite?: unknown };
        const paired = fedStore.pairFromInvite(body.invite ?? body, mainApp.now().getTime());
        return send(res, 200, paired);
      }
      if (p2 === 'peers' && p3 && method === 'DELETE') {
        return send(res, 200, { revoked: fedStore.revokePeer(p3) });
      }
      if (p2 === 'rooms' && p3 && method === 'GET') {
        return send(res, 200, { messages: fedStore.listMessages(p3, 50) });
      }
      if (p2 === 'rooms' && p3 && method === 'POST') {
        const body = (await readJson(req)) as { body?: string; senderName?: string };
        const sent = await fedStore.sendMessage(p3, body.senderName || mainApp.persona.name, String(body.body ?? ''), {
          nowMs: mainApp.now().getTime(),
        });
        return send(res, 200, sent);
      }
      return NEXT;
    }

    return NEXT;
  };
}
