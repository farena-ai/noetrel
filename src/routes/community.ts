/**
 * 7.15.0 Wave 4: Living Community, Blinded Council, Inner Mind & Glass House REST/SSE Routes.
 * Strictly owner-only (refused on demo & household member spaces).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { strictAgents } from '../agent-boundary.ts';
import { AmbientPresenceStore } from '../ambient-presence.ts';
import { discordVoiceBroker } from '../bridges/discord-voice-broker.ts';
import {
  buildGlassHousePulse,
  cleanCommunitySettings,
  communitySettingsOf,
  communityStore,
  enrichHangoutRecord,
  isNoisePersonName,
  makeCommunityModelRunner,
  runAutonomousHangout,
  type CommunityHangout,
  type StudioRunTranscriptStep,
} from '../community.ts';
import { runCompanionStudio } from '../companion-studio.ts';
import { runBlindedCouncil } from '../council.ts';
import { GROUP_CHANNEL, groupRooms } from '../group.ts';
import type { RoundMember } from '../group-round.ts';
import { generateHousePodcast, HousePodcastStore } from '../house-podcast.ts';
import { HttpError, readJson, SECURITY_HEADERS, send, validWorkspace } from '../http.ts';
import { en } from '../i18n.ts';
import { innerMindOf } from '../inner-mind.ts';
import {
  buildLivingHouseGraph,
  evaluateGossipTransfer,
  GENESIS_ARCHETYPES,
  GossipLedgerStore,
  spawnGenesisCompanion,
} from '../living-house.ts';
import { localDate } from '../memory-worker.ts';
import { providerHealth } from '../model-cascade.ts';
import { narrativeStoreOf } from '../narrative-memory.ts';
import { relationshipGraphOf, secretMatcher } from '../relationship-graph.ts';
import {
  compareRoomBranches,
  forkRoomTimeline,
  NPC_SCENARIO_PRESETS,
  runNpcScenario,
  ScenarioLabStore,
} from '../scenario-lab.ts';
import { runCuriosityFollowThrough, runSleepConsolidation } from '../sleep-consolidation.ts';
import { savePersona } from '../studio.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from '../safety.ts';
import { workspacesBase } from '../tools/workspace.ts';
import { runAdversarialWarRoom, WarRoomStore } from '../war-room.ts';
import { watchPartyHub } from '../watch-party.ts';
import { formatWorkspaceGitNote, workspaceStatus } from '../workspace-git.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

/** A "Don't spoil me" hangout as the app gets it until he asks to see it: its summary/synopsis quote what was said. */
const shielded = <T extends CommunityHangout>(h: T): T => (h.dontSpoil ? { ...h, summary: '', synopsis: '' } : h);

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
    if (sub === 'settings') {
      if (!p2 && method === 'GET') {
        const s = mainApp.settings.get();
        const cfg = communitySettingsOf(s);
        const nowIso = mainApp.now().toISOString();
        const day = localDate(nowIso, s.timeZone);
        const budget = store.budgetFor(day, nowIso);
        const companions = cm.all().map((c) => ({
          id: c.id,
          name: c.app.persona.name,
          companionOn: c.app.settings.get().companion?.on !== false,
          optedIn: c.app.settings.get().communityOptIn !== false,
        }));
        const nowMs = mainApp.now().getTime();
        const providers = (s.providers ?? []).map((p) => {
          const cached = mainApp.modelCatalog?.view(p.id)?.models ?? [];
          return {
            id: p.id,
            label: p.label,
            kind: p.kind,
            local: p.local === true,
            defaultModel: p.defaultModel ?? '',
            cachedModels: cached,
            health: providerHealth(p.id, nowMs, rootDir),
          };
        });
        let resolvedFallback: { providerId: string; providerLabel: string; model: string } | null = null;
        try {
          const fb = makeCommunityModelRunner(mainApp, { ...cfg, model: null });
          if (fb.providerId && fb.model) {
            resolvedFallback = { providerId: fb.providerId, providerLabel: fb.providerLabel, model: fb.model };
          }
        } catch { /* best-effort */ }
        return send(res, 200, {
          settings: cfg,
          companions,
          providers,
          resolvedFallback,
          strictAgents: strictAgents(),
          budget: {
            ...budget,
            tokenCap: cfg.dailyTokenCap,
            usdCap: cfg.dailyUsdCap,
            hangoutCap: cfg.maxHangoutsPerDay,
          },
        });
      }
      if (!p2 && method === 'PUT') {
        const body = await readJson(req);
        const cur = communitySettingsOf(mainApp.settings.get());
        const patch = body.settings && typeof body.settings === 'object' ? (body.settings as Record<string, unknown>) : body;
        if (patch.model && typeof patch.model === 'object') {
          const m = patch.model as Record<string, unknown>;
          const pid = String(m.providerId ?? '').trim();
          const mid = String(m.model ?? '').trim();
          if (pid && !mid) {
            throw new HttpError(400, 'Pick a model for the selected provider, or switch to Follow background model route.');
          }
        }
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
      if (p2 === 'test-model' && !p3 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const cur = communitySettingsOf(mainApp.settings.get());
        const pid = String(body.providerId ?? '').trim();
        const mid = String(body.model ?? '').trim();
        if (pid && !mid) {
          throw new HttpError(400, 'Pick or enter a model before testing.');
        }
        const testCfg = { ...cur, model: pid && mid ? { providerId: pid, model: mid } : null };
        const t0 = Date.now();
        try {
          const runnerCtx = makeCommunityModelRunner(mainApp, testCfg);
          const out = await runnerCtx.runner(
            [
              { role: 'system', content: 'You are verifying model connectivity. Reply concisely.' },
              { role: 'user', content: 'Reply with OK.' },
            ],
            24,
          );
          const reply = out.text.trim();
          if (!reply) throw new Error('Model returned an empty reply.');
          return send(res, 200, {
            ok: true,
            providerId: runnerCtx.providerId,
            providerLabel: runnerCtx.providerLabel,
            model: runnerCtx.model,
            latencyMs: Date.now() - t0,
            reply: reply.slice(0, 80),
          });
        } catch (err) {
          const label = (mainApp.settings.get().providers ?? []).find((p) => p.id === pid)?.label || pid || 'background route';
          return send(res, 200, {
            ok: false,
            providerId: pid,
            providerLabel: label,
            model: mid,
            latencyMs: Date.now() - t0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // 3. Autonomous Between-Us Hangouts
    if (sub === 'hangouts') {
      if (!p2 && method === 'GET') {
        const list = store.listHangouts(50).map((raw) => {
          const members = raw.memberIds.map((id) => ({ id, name: cm.get(id)?.app.persona.name ?? id }));
          const h = enrichHangoutRecord(store, raw, members.map((m) => m.name));
          return {
            ...shielded(h),
            messageCount: store.messageCount(h.id),
            members,
          };
        });
        return send(res, 200, { hangouts: list });
      }
      if (p2 === 'run' && !p3 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const cfg = communitySettingsOf(mainApp.settings.get());
        const memberIds = Array.isArray(body.memberIds) ? body.memberIds.map(String) : undefined;
        const kind = body.kind === 'dm' || body.kind === 'arrival' ? body.kind : undefined;
        const topic = typeof body.topic === 'string' ? body.topic : undefined;
        const dontSpoil = body.dontSpoil === true;
        const turns = body.turns !== undefined ? Number(body.turns) : undefined;
        const resRun = await runAutonomousHangout({
          cm,
          store,
          cfg,
          ...(memberIds?.length ? { memberIds } : {}),
          ...(kind ? { kind } : {}),
          ...(topic ? { topic } : {}),
          ...(turns && Number.isFinite(turns) ? { turns } : {}),
          dontSpoil,
          bypassBudgetCheck: body.ignoreCap === true,
        });
        if (!resRun.ran) throw new HttpError(400, resRun.reason ?? 'Could not run hangout.');
        return send(res, 201, resRun.hangout?.dontSpoil ? { ...resRun, hangout: shielded(resRun.hangout), messages: [] } : resRun);
      }
      if (p2 && p3 === 'continue' && method === 'POST') {
        const id = Number(p2);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid hangout id.');
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const cfg = communitySettingsOf(mainApp.settings.get());
        const turns = body.turns !== undefined ? Number(body.turns) : 4;
        const resRun = await runAutonomousHangout({
          cm,
          store,
          cfg,
          continueHangoutId: id,
          turns,
          bypassBudgetCheck: body.ignoreCap === true,
        });
        if (!resRun.ran) throw new HttpError(400, resRun.reason ?? 'Could not continue hangout.');
        return send(res, 200, resRun.hangout?.dontSpoil ? { ...resRun, hangout: shielded(resRun.hangout), messages: [] } : resRun);
      }
      if (p2 && p3 === 'join' && method === 'POST') {
        const id = Number(p2);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid hangout id.');
        const hangout = store.getHangout(id);
        if (!hangout) throw new HttpError(404, 'Hangout not found.');
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        if (hangout.dontSpoil && body.reveal !== true) {
          throw new HttpError(400, 'Reveal this spoiler-shielded hangout first before jumping in.');
        }
        const memberIds = hangout.memberIds.filter((mid) => Boolean(cm.get(mid)));
        if (memberIds.length < 2) throw new HttpError(400, 'Need at least 2 active companions from this hangout.');
        const mode = body.mode === 'director' ? 'director' : 'chat';
        const rs = groupRooms(rootDir);
        const now = mainApp.now();
        const room = rs.create(
          {
            title: hangout.title.slice(0, 80) || 'Hangout',
            members: memberIds,
            turnStyle: 'fits',
            banter: 1,
            private: false,
            roomKind: mode,
            ...(mode === 'director' ? { ownerAbsent: true, guestName: 'Scene', mindXray: true } : {}),
          },
          now,
        );
        const msgs = store.messagesOf(id).slice(-8);
        const recap = msgs.length
          ? `Continuing from Between-Us Hangout "${hangout.title}":\n${msgs.map((m) => `${m.speakerName}: ${m.content.slice(0, 320)}`).join('\n')}`
          : `Continuing from Between-Us Hangout "${hangout.title}".`;
        const copies = memberIds.map((mid) => {
          const cApp = cm.get(mid)!.app;
          const conv = cApp.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id, private: false });
          cApp.store.addMessage(conv.id, 'notice', recap, { group: true, hangoutSeed: hangout.id });
          return conv;
        });
        const mineIdx = memberIds.indexOf(app.companionId ?? 'main');
        return send(res, 201, {
          room: {
            ...room,
            members: memberIds.map((mid) => ({ id: mid, name: cm.get(mid)?.app.persona.name ?? mid })),
          },
          conversationId: copies[Math.max(0, mineIdx)]!.id,
          companion: mineIdx >= 0 ? null : memberIds[0],
        });
      }
      if (p2 && !p3 && method === 'GET') {
        const id = Number(p2);
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Invalid hangout id.');
        const rawHangout = store.getHangout(id);
        if (!rawHangout) throw new HttpError(404, 'Hangout not found.');
        const members = rawHangout.memberIds.map((mid) => ({ id: mid, name: cm.get(mid)?.app.persona.name ?? mid }));
        const hangout = enrichHangoutRecord(store, rawHangout, members.map((m) => m.name));
        const q = new URL(req.url ?? '/', 'http://x').searchParams;
        const reveal = q.get('reveal') === '1';
        const allMsgs = store.messagesOf(id);
        const messages = hangout.dontSpoil && !reveal ? [] : allMsgs;
        const shortTitle = hangout.title.slice(0, 80).toLowerCase();
        const boardItems = store.listBoard(40).filter((b) => b.title.toLowerCase() === shortTitle);
        const projects = store.listProjects(30).filter((p) => p.title.toLowerCase() === hangout.title.toLowerCase() || p.title.toLowerCase() === shortTitle);
        return send(res, 200, {
          hangout: {
            ...(reveal ? hangout : shielded(hangout)),
            messageCount: allMsgs.length,
            members,
          },
          messages,
          boardItems,
          projects,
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
      if (p2 && p3 === 'files' && method === 'POST') {
        const body = await readJson(req);
        const name = String(body.name ?? '').trim();
        const content = String(body.content ?? '');
        if (!name) throw new HttpError(400, 'File name required.');
        const ownerName = mainApp.settings.get().ownerName?.trim() || 'Owner';
        const updated = store.saveProjectFile(
          p2,
          { name, content, author: typeof body.author === 'string' && body.author.trim() ? body.author.trim() : ownerName },
          mainApp.now().toISOString(),
        );
        if (!updated) throw new HttpError(404, 'Community project not found.');
        return send(res, 200, { project: updated, files: store.listProjectFiles(updated.slug) });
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

    // 5b. Autonomous Co-Dev Studio Background Runs -> Review Cards
    if (sub === 'studio' && p2 === 'runs') {
      if (!p3 && method === 'GET') {
        const runs = store.listStudioRuns(20).map((r) => ({
          ...r,
          members: r.memberIds.map((mid) => ({ id: mid, name: cm.get(mid)?.app.persona.name ?? mid })),
        }));
        return send(res, 200, { runs });
      }
      if (p3 && method === 'GET') {
        const rid = Number(p3);
        if (!Number.isInteger(rid) || rid <= 0) throw new HttpError(400, 'Invalid studio run id.');
        const run = store.getStudioRun(rid);
        if (!run) throw new HttpError(404, 'Studio run not found.');
        return send(res, 200, {
          run: {
            ...run,
            members: run.memberIds.map((mid) => ({ id: mid, name: cm.get(mid)?.app.persona.name ?? mid })),
          },
        });
      }
    }
    if (sub === 'studio' && p2 === 'run-async' && !p3 && method === 'POST') {
      const body = await readJson(req);
      const goal = String(body.goal ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      if (!goal) throw new HttpError(400, 'Describe a build goal for the Co-Dev Studio.');
      if (detectMinorSexualContent(goal, { owner: true })) throw new HttpError(400, MINOR_BLOCK_REPLY);
      const workspace = validWorkspace(body.workspace ?? 'main');
      const rs = groupRooms(rootDir);
      let room = typeof body.roomId === 'string' && body.roomId ? rs.get(body.roomId) : undefined;
      const now = mainApp.now();
      const nowIso = now.toISOString();
      if (!room) {
        const ids = Array.isArray(body.memberIds) && body.memberIds.length
          ? [...new Set(body.memberIds.map(String))].filter((id) => Boolean(cm.get(id)))
          : cm.all().slice(0, 3).map((c) => c.id);
        if (ids.length < 2) throw new HttpError(400, 'Co-Dev Studio requires at least 2 companions.');
        room = rs.create(
          {
            title: String(body.title ?? '').trim().slice(0, 80) || `Studio · ${goal.slice(0, 48)}`,
            members: ids,
            turnStyle: 'fits',
            banter: 1,
            private: false,
            roomKind: 'work',
            workspace,
          },
          now,
        );
      }
      if (room.ownerAbsent || room.roomKind !== 'work') {
        throw new HttpError(400, 'Co-Dev Studio requires an owner-present Work Studio room.');
      }
      const members: RoundMember[] = room.members.flatMap((mid, i): RoundMember[] => {
        const cApp = cm.get(mid)?.app;
        if (!cApp) return [];
        const conv =
          cApp.store.findChannelConversation(GROUP_CHANNEL, room!.id) ??
          cApp.store.createConversation({ title: room!.title, channel: GROUP_CHANNEL, channelKey: room!.id, private: false, workspace, mode: 'coding' });
        return [{ id: mid, app: cApp, convId: conv.id, speaker: { id: mid, name: cApp.persona.name, color: i } }];
      });
      if (members.length < 2) throw new HttpError(400, 'Co-Dev Studio requires at least 2 active companions.');

      const record = store.createStudioRun({
        roomId: room.id,
        title: room.title,
        workspace,
        goal,
        memberIds: members.map((m) => m.id),
        nowIso,
      });

      const workRoom = room;
      void (async () => {
        const transcript: StudioRunTranscriptStep[] = [];
        let curPhase: 'plan' | 'execute' | 'review' = 'plan';
        let curSpeaker: { id: string; name: string } | null = null;
        let curText = '';
        const ctl = new AbortController();
        const timeout = setTimeout(() => ctl.abort(new Error('Background Studio run timed out')), 10 * 60_000);
        try {
          for await (const ev of runCompanionStudio({
            room: workRoom,
            rooms: rs,
            members,
            viewerId: members[0]!.id,
            goal,
            signal: ctl.signal,
          })) {
            if (ev.type === 'studio_phase') {
              if (ev.phase === 'plan' || ev.phase === 'execute' || ev.phase === 'review') curPhase = ev.phase;
              store.updateStudioRun(record.id, { phase: ev.phase, transcript, nowIso: mainApp.now().toISOString() });
            } else if (ev.type === 'speaker' && ev.speaker) {
              curSpeaker = { id: ev.speaker.id, name: ev.speaker.name };
              curText = '';
            } else if (ev.type === 'token') {
              curText += ev.text;
            } else if (ev.type === 'done' && curSpeaker && curText.trim()) {
              transcript.push({
                phase: curPhase,
                speakerId: curSpeaker.id,
                speakerName: curSpeaker.name,
                content: curText.trim().slice(0, 3200),
                createdAt: mainApp.now().toISOString(),
              });
              curText = '';
              store.updateStudioRun(record.id, { phase: curPhase, transcript, nowIso: mainApp.now().toISOString() });
            }
          }
          let diffSummary = '';
          try {
            const wsDir = join(workspacesBase(mainApp), 'workspaces', workspace);
            if (existsSync(wsDir)) {
              const git = await workspaceStatus(wsDir);
              diffSummary = git ? formatWorkspaceGitNote(git) : 'Clean workspace (no git diff).';
            }
          } catch { /* optional git check */ }
          const finalSummary = transcript.at(-1)?.content.slice(0, 480) || 'Studio build finished.';
          const doneIso = mainApp.now().toISOString();
          store.updateStudioRun(record.id, {
            status: 'ready',
            phase: 'done',
            summary: finalSummary,
            diffSummary,
            transcript,
            nowIso: doneIso,
          });
          store.addDigest({
            kind: 'studio',
            title: `Studio Ready: ${workRoom.title}`,
            summary: `${finalSummary.slice(0, 200)}${diffSummary ? ` · ${diffSummary.slice(0, 120)}` : ''}`,
            refId: String(record.id),
            nowIso: doneIso,
          });
        } catch (err) {
          const failIso = mainApp.now().toISOString();
          store.updateStudioRun(record.id, {
            status: 'failed',
            phase: 'failed',
            summary: err instanceof Error ? err.message : String(err),
            transcript,
            nowIso: failIso,
          });
        } finally {
          clearTimeout(timeout);
        }
      })();

      return send(res, 202, {
        run: {
          ...record,
          members: members.map((m) => ({ id: m.id, name: m.speaker.name })),
        },
      });
    }

    // 6. Blinded Council (History & Live SSE Deliberation)
    if (sub === 'councils' && !p2 && method === 'GET') {
      return send(res, 200, { councils: store.listCouncils(20) });
    }
    if (sub === 'council' && !p2 && method === 'POST') {
      const body = await readJson(req);
      const question = String(body.question ?? '').replace(/\s+/g, ' ').trim();
      if (!question) throw new HttpError(400, 'Ask a question for the Council to deliberate on.');
      // Before the stream starts, so the app shows it like any refused request.
      if (detectMinorSexualContent(question, { owner: true })) throw new HttpError(400, MINOR_BLOCK_REPLY);
      const ids = Array.isArray(body.memberIds) && body.memberIds.length ? [...new Set(body.memberIds.map(String))] : cm.all().map((c) => c.id);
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
      /** What he starts by hand here counts toward the same daily caps as the rest of community life. */
      const spent = (tokens: number, usdOf: (n: number) => number) => {
        if (tokens > 0) store.recordBudget(localDate(nowIso, mainApp.settings.get().timeZone), { tokens, usd: usdOf(tokens) }, nowIso);
      };

      if (!p3 && method === 'GET') {
        const hasSecret = secretMatcher(graph);
        const ownerName = mainApp.settings.get().ownerName?.trim() || 'Owner';
        const reserved = new Set([ownerName, ...cm.all().map((c) => c.app.persona.name)].map((n) => n.trim().toLowerCase()).filter(Boolean));
        graph.pruneNoiseAndDuplicates(reserved);
        const people = (target.app.people?.list({ status: 'all', limit: 100 }) ?? [])
          .filter((p) => !p.private && !isNoisePersonName(p.name, reserved) && !hasSecret(p.name) && !hasSecret(p.notes ?? ''))
          .map((p) => ({
            id: p.id,
            name: p.name,
            relation: p.relation ?? '',
            circle: p.circle ?? 'other',
            status: p.status,
            notes: (p.notes ?? '').slice(0, 200),
            factsCount: target.app.people?.facts(p.id).filter((f) => !f.private && !f.supersededBy && !hasSecret(f.content)).length ?? 0,
          }));
        const arcs = narrativeStoreOf(target.app.store.db)
          .listArcs({ status: 'open', space: 'personal', privateConvId: null, limit: 12 })
          .filter((a) => !hasSecret(a.title) && !hasSecret(a.summary))
          .map((a) => ({ id: a.id, slug: a.slug, title: a.title, summary: a.summary, salience: a.salience, updatedAt: a.updatedAt }));
        return send(res, 200, {
          companion: { id: target.id, name: target.app.persona.name },
          drives: mind.drives(now),
          thoughts: mind.recentThoughts({ privateConvId: null, limit: 30 }),
          stances: mind.listStances(40),
          edges: graph.listEdges(),
          secrets: graph.listSecrets({ activeOnly: false, limit: 30 }),
          snapshots: mind.listSnapshots(20),
          people,
          arcs,
        });
      }
      if (p3 === 'people' && p4) {
        const pid = Number(p4);
        if (!Number.isInteger(pid) || pid <= 0 || !target.app.people) throw new HttpError(404, 'Person card not found.');
        const card = target.app.people.all().find((x) => x.id === pid);
        if (!card || card.private) throw new HttpError(404, 'Person card not found.');
        if (parts[5] === 'promote' && method === 'POST') {
          const updated = target.app.people.update(pid, { status: 'active' });
          if (!updated) throw new HttpError(404, 'Person card not found.');
          return send(res, 200, { person: updated });
        }
        if (!parts[5] && method === 'DELETE') {
          if (!target.app.people.reject(pid)) throw new HttpError(404, 'Person card not found.');
          return send(res, 200, { ok: true });
        }
      }
      if (p3 === 'sleep' && !p4 && method === 'POST') {
        const cfg = communitySettingsOf(mainApp.settings.get());
        const { runner, estimateUsd } = makeCommunityModelRunner(target.app, cfg);
        const result = await runSleepConsolidation(target.app, { force: true, runModel: runner });
        spent(result.tokensUsed, estimateUsd);
        return send(res, 200, { result });
      }
      if (p3 === 'curiosity' && !p4 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        if (typeof body.text === 'string' && body.text.trim()) {
          const thought = mind.addThought({ kind: 'curiosity', text: body.text.trim(), topic: typeof body.topic === 'string' ? body.topic : null, nowIso });
          return send(res, 201, { thought });
        }
        const cfg = communitySettingsOf(mainApp.settings.get());
        const { runner, estimateUsd } = makeCommunityModelRunner(target.app, cfg);
        const result = await runCuriosityFollowThrough(target.app, { allowWeb: cfg.allowWebCuriosity, runModel: runner });
        spent(result.tokensUsed, estimateUsd);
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

    // 8. 7.18.0: First-Time Easy Setup Readiness Checklist
    if (sub === 'setup-checklist' && !p2 && method === 'GET') {
      const s = mainApp.settings.get();
      const cfg = communitySettingsOf(s);
      const companions = cm.all();
      const hasBrain = Boolean((s.providers ?? []).length > 0 && (s.defaultModel || (s.providers ?? []).some((p) => p.defaultModel)));
      const hasVoice = Boolean((mainApp.voice?.voices().length ?? 0) > 0 || (s.voice?.tts && s.voice.tts !== 'off'));
      const hasDiscord = companions.some((c) => Boolean(c.app.settings.get().discord?.enabled && c.app.settings.get().discord?.ownerUserId));
      const hasDiscordVoice = companions.some((c) => Boolean(c.app.settings.get().discord?.voiceChannels));
      const pStore = new HousePodcastStore(store.db, rootDir);
      const hasPodcast = pStore.list(1).length > 0;
      const ambTokens = new AmbientPresenceStore(store.db).listTokens().length;
      const items = [
        { id: 'brain', done: hasBrain, title: en('Connect an AI brain'), detail: en('Pick local Ollama (free), your Claude/Codex/Grok subscription, or an API key in Settings -> Models & usage.'), action: 'settings:models-providers' },
        { id: 'companions', done: companions.length >= 2, title: en('Add a second companion'), detail: en('Use Companion Genesis Studio to spawn contrasting personalities so your house comes alive.'), action: 'tab:house' },
        { id: 'community', done: cfg.enabled, title: en('Enable Living Community + budget cap'), detail: en('Pick a cheap or local model and a daily cap (e.g., $0.50/day or free local Ollama) in Guardrails & Model.'), action: 'tab:settings' },
        { id: 'voice', done: hasVoice, title: en('Turn on Voice & Morning House Podcast'), detail: en('Install free local Kokoro/Piper voices or pick a cloud voice in Settings -> Voice, then generate a podcast.'), action: 'tab:podcast' },
        { id: 'discord', done: hasDiscord, title: en('Connect Discord or Telegram'), detail: en('Link your Discord bot in Settings -> Connections -> Apps and services -> Discord to chat, share links/videos, and set per-person boundaries.'), action: 'settings:co-discord' },
        { id: 'discord-voice', done: hasDiscordVoice, title: en('Enable Discord Voice Channels'), detail: en('Turn on Discord Voice Channel Presence in Settings -> Connections -> Apps and services -> Discord, then say /voice join in Discord.'), action: 'settings:co-discord' },
        { id: 'podcast', done: hasPodcast, title: en('Generate your first Morning House Podcast'), detail: en('Let two companions record a 60–90s morning show recapping your day and their latest highlights.'), action: 'tab:podcast' },
        { id: 'ambient', done: ambTokens > 0, title: en('Connect Stream Deck / Shortcuts (optional)'), detail: en('Create a 1-click hardware trigger token for Focus mode, Morning Podcast, or the Private Local kill-switch.'), action: 'tab:ambient' },
      ];
      return send(res, 200, {
        doneCount: items.filter((i) => i.done).length,
        totalCount: items.length,
        items,
      });
    }

    // 9. 7.18.0 Pillar 1: Active Multi-Companion Discord Voice Channels
    if (sub === 'voice-rooms' && !p2 && method === 'GET') {
      return send(res, 200, { channels: discordVoiceBroker.activeChannels() });
    }

    // 10. 7.18.0 Pillar 2: Morning House Podcast (Two-Companion Audio Briefing)
    if (sub === 'podcasts') {
      const pStore = new HousePodcastStore(store.db, rootDir);
      if (!p2 && method === 'GET') {
        return send(res, 200, { podcasts: pStore.list(20) });
      }
      if (p2 === 'generate' && !p3 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const hostIds = Array.isArray(body.hostIds) ? body.hostIds.map(String) : undefined;
        const topic = typeof body.topic === 'string' ? body.topic : undefined;
        const voice = body.voice === 'chosen' ? 'chosen' : 'local';
        try {
          const out = await generateHousePodcast({
            cm,
            communityStore: store,
            podcastStore: pStore,
            ...(hostIds?.length ? { hostIds } : {}),
            ...(topic ? { topic } : {}),
            voice,
          });
          return send(res, 201, out);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      const pid = Number(p2);
      if (Number.isInteger(pid) && pid > 0) {
        if (p3 === 'audio' && method === 'GET') {
          const found = pStore.audioBytes(pid);
          if (!found) throw new HttpError(404, 'Podcast audio not found.');
          res.writeHead(200, {
            'content-type': found.mime,
            'content-length': String(found.bytes.length),
            'cache-control': 'private, max-age=300',
            ...SECURITY_HEADERS,
          });
          res.end(found.bytes);
          return;
        }
        if (!p3 && method === 'DELETE') {
          if (!pStore.delete(pid)) throw new HttpError(404, 'Podcast not found.');
          return send(res, 200, { ok: true });
        }
      }
    }

    // 11. 7.18.0 Pillar 3: Autonomous NPC Guest Actors & Timeline Forking / Inner Mind Diff Lab
    if (sub === 'lab') {
      const labStore = new ScenarioLabStore(store.db);
      if (p2 === 'presets' && !p3 && method === 'GET') {
        return send(res, 200, { presets: NPC_SCENARIO_PRESETS });
      }
      if (p2 === 'runs' && !p3 && method === 'GET') {
        return send(res, 200, { runs: labStore.listRuns(20) });
      }
      if (p2 === 'npc-run' && !p3 && method === 'POST') {
        const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
        const memberIds = Array.isArray(body.memberIds) && body.memberIds.length
          ? body.memberIds.map(String)
          : cm.all().slice(0, 2).map((c) => c.id);
        const whispers: Record<string, string> = {};
        if (body.whispers && typeof body.whispers === 'object') {
          for (const [k, v] of Object.entries(body.whispers as Record<string, unknown>)) {
            if (typeof v === 'string' && v.trim()) whispers[k] = v.trim();
          }
        }
        try {
          const resRun = await runNpcScenario({
            cm,
            rootDir,
            communityStore: store,
            labStore,
            memberIds,
            presetId: typeof body.presetId === 'string' ? body.presetId : undefined,
            npcName: typeof body.npcName === 'string' ? body.npcName : undefined,
            npcPersona: body.npcPersona != null && String(body.npcPersona).trim() ? String(body.npcPersona) : undefined,
            hiddenMotive: typeof body.hiddenMotive === 'string' ? body.hiddenMotive : undefined,
            openingCue: typeof body.openingCue === 'string' ? body.openingCue : undefined,
            rounds: body.rounds !== undefined ? Number(body.rounds) : 2,
            ...(Object.keys(whispers).length ? { whispers } : {}),
          });
          return send(res, 201, resRun);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      if (p2 === 'branches') {
        if (!p3 && method === 'GET') {
          const parentRoomId = new URL(req.url ?? '/', 'http://x').searchParams.get('roomId') || undefined;
          return send(res, 200, { branches: labStore.listBranches(parentRoomId, 25), rooms: groupRooms(rootDir).list().slice(0, 25) });
        }
        const bid = Number(p3);
        if (Number.isInteger(bid) && bid > 0 && p4 === 'diff' && method === 'GET') {
          try {
            return send(res, 200, compareRoomBranches(cm, rootDir, labStore, bid));
          } catch (err) {
            throw new HttpError(404, err instanceof Error ? err.message : String(err));
          }
        }
      }
      if (p2 === 'fork' && !p3 && method === 'POST') {
        const body = await readJson(req);
        const roomId = String(body.roomId ?? '').trim();
        if (!roomId) throw new HttpError(400, 'roomId is required.');
        try {
          const forked = forkRoomTimeline({
            cm,
            rootDir,
            labStore,
            roomId,
            ...(body.upToIndex !== undefined ? { upToIndex: Number(body.upToIndex) } : {}),
            ...(typeof body.label === 'string' ? { label: body.label } : {}),
            ...(typeof body.twist === 'string' ? { twist: body.twist } : {}),
          });
          return send(res, 201, forked);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
    }

    // 12. 7.18.0 Pillar 4: Living House Social Map, Asymmetric Gossip Physics & Companion Genesis Studio
    if (sub === 'house') {
      if (p2 === 'graph' && !p3 && method === 'GET') {
        return send(res, 200, buildLivingHouseGraph(cm, store));
      }
      if (p2 === 'gossip-check' && !p3 && method === 'POST') {
        const body = await readJson(req);
        const sourceId = String(body.sourceId ?? '').trim();
        const holderId = String(body.holderId ?? '').trim();
        const topic = String(body.topic ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
        const targetName = String(body.targetName ?? mainApp.settings.get().ownerName ?? 'Owner').trim().slice(0, 60);
        const targetIsOwner = body.targetIsOwner !== false;
        const src = cm.get(sourceId);
        const holder = cm.get(holderId);
        if (!src || !holder || !topic) throw new HttpError(400, 'sourceId, holderId, and topic are required.');
        const graph = relationshipGraphOf(holder.app.store.db);
        const secrets = graph.listSecrets({ activeOnly: true, limit: 30 });
        const protectedBySecret = secrets.some(
          (s) =>
            topic.toLowerCase().includes(s.topic.toLowerCase()) &&
            (s.keepFrom.includes('*') || s.keepFrom.some((k) => k.toLowerCase() === targetName.toLowerCase())),
        );
        const srcEdge = graph.getEdge('companion', src.id);
        const targetEdge = targetIsOwner ? graph.getEdge('owner', 'owner') : graph.listEdges().find((e) => e.entityName.toLowerCase() === targetName.toLowerCase());
        const traits = (holder.app.persona.traits ?? {}) as Record<string, number>;
        const holderDiscretion = Math.max(0.2, Math.min(0.95, 1 - ((traits.talkative ?? 5) / 14)));
        const decision = evaluateGossipTransfer({
          topic,
          protectedBySecret,
          holderDiscretion,
          trustWithSource: srcEdge?.trust ?? 0.5,
          warmthWithTarget: targetEdge?.warmth ?? 0.5,
          loyaltyToOwner: targetEdge?.loyalty ?? 0.75,
          targetIsOwner,
        });
        const entry = new GossipLedgerStore(store.db).record({
          sourceId: src.id,
          sourceName: src.app.persona.name,
          holderId: holder.id,
          holderName: holder.app.persona.name,
          targetName,
          topic,
          ...decision,
          createdAt: mainApp.now().toISOString(),
        });
        return send(res, 200, { entry });
      }
    }

    if (sub === 'genesis') {
      if (p2 === 'archetypes' && !p3 && method === 'GET') {
        return send(res, 200, { archetypes: GENESIS_ARCHETYPES });
      }
      if (p2 === 'spawn' && !p3 && method === 'POST') {
        const body = await readJson(req);
        const archetypeId = String(body.archetypeId ?? '').trim();
        if (!archetypeId) throw new HttpError(400, 'Pick an archetype first.');
        const pronouns = body.pronouns === 'he' || body.pronouns === 'they' ? body.pronouns : 'she';
        try {
          const out = await spawnGenesisCompanion({
            cm,
            communityStore: store,
            archetypeId,
            ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}),
            pronouns,
            arrivalHangout: body.arrivalHangout === true,
          });
          return send(res, 201, out);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
    }

    // 13. 7.18.0 Pillar 5: Multi-Companion Live Watch Party
    if (sub === 'watch-party') {
      if (p2 === 'status' && !p3 && method === 'GET') {
        return send(res, 200, { sessions: watchPartyHub.status() });
      }
      if (p2 === 'frame' && !p3 && method === 'POST') {
        const body = await readJson(req);
        const memberIds = Array.isArray(body.memberIds) && body.memberIds.length
          ? body.memberIds.map(String)
          : cm.all().slice(0, 2).map((c) => c.id);
        try {
          const out = await watchPartyHub.processFrame(cm, {
            sessionId: String(body.sessionId ?? 'default'),
            title: typeof body.title === 'string' ? body.title : undefined,
            note: typeof body.note === 'string' ? body.note : undefined,
            memberIds,
            imageBase64: String(body.imageBase64 ?? ''),
            mime: typeof body.mime === 'string' ? body.mime : 'image/jpeg',
            force: body.force === true,
            minIntervalMs: body.minIntervalMs !== undefined ? Number(body.minIntervalMs) : undefined,
          });
          return send(res, 200, out);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
      if (p2 && !p3 && method === 'DELETE') {
        return send(res, 200, { ok: watchPartyHub.clearSession(p2) });
      }
    }

    // 14. 7.18.0 Pillar 7: Adversarial Multi-Companion Engineering War Room
    if (sub === 'war-room') {
      const warStore = new WarRoomStore(store.db);
      if (p2 === 'runs' && !p3 && method === 'GET') {
        return send(res, 200, { runs: warStore.list(20) });
      }
      if (p2 === 'runs' && p3 && method === 'GET') {
        const wid = Number(p3);
        if (!Number.isInteger(wid) || wid <= 0) throw new HttpError(400, 'Invalid war room run id.');
        const run = warStore.get(wid);
        if (!run) throw new HttpError(404, 'War room run not found.');
        return send(res, 200, { run });
      }
      if (p2 === 'run' && !p3 && method === 'POST') {
        const body = await readJson(req);
        const goal = String(body.goal ?? '').trim();
        if (!goal) throw new HttpError(400, 'Describe a build goal for the Adversarial War Room.');
        const workspace = validWorkspace(body.workspace ?? 'main');
        const memberIds = Array.isArray(body.memberIds) && body.memberIds.length ? body.memberIds.map(String) : undefined;
        try {
          const run = await runAdversarialWarRoom({
            cm,
            rootDir,
            communityStore: store,
            warStore,
            goal,
            workspace,
            ...(memberIds?.length ? { memberIds } : {}),
            maxRounds: body.maxRounds !== undefined ? Number(body.maxRounds) : 2,
            createWorktree: body.createWorktree !== false,
          });
          return send(res, 201, { run });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      }
    }

    return NEXT;
  };
}
