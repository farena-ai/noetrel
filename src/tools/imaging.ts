// T212 D (docs/IMAGE_STUDIO.md): her tools for the Image studio, the owner's only (never members, kids or
// the demo). Anything that draws or trains uses the GPU host, so it asks first (the Allow card) and goes
// through the GPU queue; with no GPU host she says how to connect one instead.
//   image_make        a picture from words, a style, a character, a project's brand, or a library workflow
//   image_studio      what is there: the GPU host, styles, characters, workflows, trainings (reads only)
//   workflow_check    is a library workflow ready on the GPU host (missing nodes and models)?
//   character_save    keep a character (words, reference pictures, how it is held); or her own look
//   character_sheet   draw a character's reference sheet
//   style_train       start a training the owner prepared WITH consent in Image studio → Train a style
//   brand_kit         a project's brand kit: read, change, write brand/ into the workspace
//   app_assets        icons in every size, splash screens, store screenshots, sprite sheets
import type { AppContext } from '../chat.ts';
import { resolveProvider } from '../chat.ts';
import { seesPictures } from '../providers/types.ts';
import { assetRuns, assetsText, ICON_SETS, makeIcons, makeScreenshots, makeSplash, makeSpriteSheet, SPLASH_SIZES, type IconSet, type SplashSize } from '../imaging/assets.ts';
import { brandText, getBrand, saveBrand, writeBrandFiles } from '../imaging/brand.ts';
import { characterLine, companionCharacter, saveCharacter } from '../imaging/characters.ts';
import { checkText } from '../imaging/comfy.ts';
import { SIZE_NAMES } from '../imaging/recipes.ts';
import { studioFor, type StudioJob } from '../imaging/studio.ts';
import { trainingLine } from '../imaging/train.ts';
import { workflowLine } from '../imaging/workflows.ts';
import { findProject, PlatformError } from '../platform/common.ts';
import { SHOT_SIZES, type ShotSize } from '../platform/store-helper.ts';
import type { Tool, ToolContext } from './types.ts';
import { ToolError } from './types.ts';

const byName = <T extends { id: number; name: string }>(list: T[], v: unknown): T | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).trim();
  return list.find((x) => String(x.id) === s.replace(/^#/, '')) ?? list.find((x) => x.name.toLowerCase() === s.toLowerCase());
};

export function createImagingTools(getApp: () => AppContext): Tool[] {
  const studio = () => studioFor(getApp());
  const on = () => {
    const app = getApp();
    return Boolean(!app.member && !app.demo && studio());
  };
  const need = () => {
    const s = studio();
    if (!s) throw new ToolError('The Image studio is the owner’s.');
    return s;
  };
  const guard = async <R>(f: () => Promise<R> | R): Promise<R> => {
    try {
      return await f();
    } catch (err) {
      if (err instanceof PlatformError) throw new ToolError(err.message);
      throw err;
    }
  };
  /** 5.1.0: Optional vision self-critique — inspects the generated image against the prompt and suggests an art-director retry if it missed the mark. */
  const critiqueImage = async (
    app: AppContext,
    prompt: string,
    bytes: Buffer,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; score: number; issues: string; refinedPrompt?: string; needsTextEngine?: boolean } | undefined> => {
    try {
      const s = app.settings.get();
      const route = s.routes?.vision ?? (s.defaultProviderId ? { providerId: s.defaultProviderId, model: s.defaultModel } : undefined);
      if (!route?.providerId) return undefined;
      const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: 'vision-critique' });
      if (!seesPictures(resolved.provider.config)) return undefined;
      let out = '';
      const stream = resolved.provider.stream({
        model: resolved.model,
        maxTokens: 320,
        temperature: 0,
        reasoning: 'none',
        signal: AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])]),
        messages: [
          {
            role: 'system',
            content:
              'You are a strict art director auditing a newly generated image against the requested prompt. Reply ONLY with compact JSON: {"score":1-10,"ok":true|false,"issues":"brief issues or none","needsTextEngine":true|false,"refinedPrompt":"improved prompt if score < 7 else empty"}. Mark ok:false and score<7 if requested text/postmarks/stamps are garbled or missing, key requested objects are absent, or composition is visibly broken. Set needsTextEngine:true if legible text was mangled.',
          },
          {
            role: 'user',
            content: `Requested prompt:\n${prompt.slice(0, 1200)}\n\nAudit this generated image strictly.`,
            images: [{ mime: 'image/png', data: bytes.toString('base64') }],
          },
        ],
      });
      for await (const ev of stream) {
        if (ev.type === 'text') out += ev.text;
      }
      const a = out.indexOf('{');
      const z = out.lastIndexOf('}');
      if (a < 0 || z <= a) return undefined;
      const parsed = JSON.parse(out.slice(a, z + 1)) as Record<string, unknown>;
      const score = Math.max(1, Math.min(10, Number(parsed.score) || 7));
      return {
        ok: parsed.ok === false ? false : score >= 7,
        score,
        issues: String(parsed.issues ?? '').slice(0, 240),
        ...(typeof parsed.refinedPrompt === 'string' && parsed.refinedPrompt.trim().length > 20 ? { refinedPrompt: parsed.refinedPrompt.trim().slice(0, 1500) } : {}),
        needsTextEngine: Boolean(parsed.needsTextEngine),
      };
    } catch {
      return undefined;
    }
  };
  /** Waits a while, optionally runs vision self-critique, shows the pictures in the chat, and says where they are. */
  const finish = async (job: StudioJob, ctx: ToolContext, ms: number, attachNow = true) => {
    const s = need();
    const j = await s.wait(job.id, ms, ctx.signal);
    const text = s.jobText(j);
    const app = getApp();
    if (attachNow && j.status === 'done' && ctx.saveImage && ctx.attachImage) {
      for (const id of j.libraryIds.slice(0, 4)) {
        const doc = app.library?.get(id);
        const b = doc ? app.library!.file(doc) : undefined;
        if (b) ctx.attachImage(ctx.saveImage(b));
      }
    }
    return { job: j, text };
  };
  return [
    {
      spec: {
        name: 'image_make',
        description:
          'Make a high-quality picture in the Image studio using the owner’s best available image engine (Smart Auto by default — leave engine unset so it automatically routes text-heavy designs like postcards/posters/logos to OpenAI or Grok when configured, and uses Local/Cloud ComfyUI for art, LoRAs, characters, or workflows). Automatically runs vision self-critique when enabled to verify quality and refine once if needed. Saved in the Library and Image studio → History. Never anything sexual involving minors; explicit only where adult mode allows it, and never from a real photo.',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description:
                'Rich, art-directed visual description: specify medium/style & era (e.g. 1950s screen-printed linen travel poster, editorial photography, watercolor), composition & focal subject, lighting & cohesive color palette, surface texture (paper grain, ink, lighting), and authentic fine details (exact text/postmarks if needed). Never pass a bare 5-word literal prompt.',
            },
            style: { type: 'string', description: 'A style preset name or id (image_studio lists them).' },
            character: { type: 'string', description: 'A character name or id.' },
            referenceVersions: {type:'array',items:{type:'integer'},maxItems:2,description:'When asked to use prior pictures as references, select up to two local image results in this conversation, numbered from 1 in creation order.'},
            project: { type: 'string', description: 'A project name or id: its brand kit colours go in.' },
            workflow: { type: 'string', description: 'A library workflow name or id to draw with.' },
            size: { type: 'string', enum: SIZE_NAMES },
            count: { type: 'number', description: '1-4 pictures.' },
            engine: { type: 'string', enum: ['auto', 'comfyui', 'comfyui-cloud', 'openai', 'grok', 'provider'], description: 'Leave unset or "auto" (recommended) to honor the owner’s default image engine and smart text-accuracy routing.' },
            providerId: { type: 'string', description: 'Optional provider id when engine is "provider".' },
          },
          required: ['prompt'],
        },
      },
      defaultPermission: 'ask',
      isAvailable: on,
      summarize: (a) => `Make a picture${a.character ? ` of ${String(a.character)}` : ''}: ${String(a.prompt ?? '').slice(0, 100)}`,
      async run(args, ctx) {
        const s = need();
        const app = getApp();
        if (s.preferred() && !ctx.conversationId) throw new ToolError('Use a personal chat to request a local image.');
        const savedStyles = s.store.styles();
        const style = byName(savedStyles, args.style);
        let styleAdjective = '';
        if (args.style && !style) {
          if (savedStyles.length > 0) {
            throw new ToolError(`There is no style "${String(args.style)}". Styles: ${savedStyles.map((x) => x.name).join(', ')}.`);
          }
          // 5.1.1: When no custom style presets are saved yet, fold descriptive words like "vintage" into the prompt instead of failing.
          styleAdjective = String(args.style).trim().slice(0, 80);
        }
        const character = byName(s.store.characters(), args.character);
        if (args.character && !character) throw new ToolError(`There is no character "${String(args.character)}". Characters: ${s.store.characters().map((x) => x.name).join(', ') || 'none yet'}.`);
        const workflow = byName(s.store.workflows(), args.workflow);
        if (args.workflow && !workflow) throw new ToolError(`There is no workflow "${String(args.workflow)}" in the library.`);
        const project = args.project ? await guard(() => findProject(app, args.project, ctx.conversationId)) : undefined;
        const rawPrompt = String(args.prompt ?? '').trim();
        const promptText = styleAdjective && !rawPrompt.toLowerCase().includes(styleAdjective.toLowerCase()) ? `${styleAdjective} style, ${rawPrompt}` : rawPrompt;
        let references: number[] | undefined;
        if (args.referenceVersions !== undefined) {
          if (!s.preferred() || !ctx.conversationId || !Array.isArray(args.referenceVersions) || args.referenceVersions.length<1 || args.referenceVersions.length>2) throw new ToolError('Choose one or two images from this chat with a local reference engine.');
          const images = app.store.messages(ctx.conversationId).flatMap(m=>m.role==='assistant' && Array.isArray(m.meta?.nativePictures)?m.meta.nativePictures:[]);
          references=args.referenceVersions.map(n=>{
            if (!Number.isSafeInteger(n) || !Number.isSafeInteger(images[n-1])) throw new ToolError('Which earlier image should I use?');
            return Number(images[n-1]);
          });
        }
        const makeOpts = {
          ...(references?{native:{referenceIds:references}}:{}),
          prompt: promptText,
          ...(style ? { styleId: style.id } : {}),
          ...(character ? { characterId: character.id } : {}),
          ...(workflow ? { workflowId: workflow.id } : {}),
          ...(project ? { projectId: project.id } : {}),
          ...((SIZE_NAMES as string[]).includes(String(args.size)) ? { size: args.size as never } : {}),
          ...(args.count ? { count: Number(args.count) } : {}),
          ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        };
        const wordsOnly = !workflow && !style?.lora && (!character || character.method === 'words');
        const resolved = await s.resolveEngine({
          prompt: promptText,
          engine: !s.preferred() && typeof args.engine === 'string' ? args.engine : 'auto',
          providerId: typeof args.providerId === 'string' ? args.providerId : undefined,
          wordsOnly,
        });
        let r: Awaited<ReturnType<typeof s.make>>;
        try {
          r = await s.make({ ...makeOpts, automatic:true, engine: resolved.engine, ...(resolved.providerId ? { providerId: resolved.providerId } : {}) });
        } catch (err) {
          // Last-chance fallback if requested cloud engine fails with missing key: try ComfyUI before failing.
          if (resolved.engine !== 'provider' && resolved.engine !== 'comfyui' && err instanceof ToolError && /No (?:OpenAI|Grok|image-capable)/i.test(err.message)) {
            r = await s.make({ ...makeOpts, engine: 'comfyui' });
          } else {
            throw err;
          }
        }
        if ('gpu' in r) return `${r.gpu.message} Connect it in Settings → Models & usage → GPU (remote ComfyUI), or configure Cloud ComfyUI, OpenAI, Grok, or an image-capable provider there. If no image generator is connected right now, you can still deliver a rich, self-contained HTML+SVG visual via make_document (format "html") instead of stalling.`;
        const first = await finish(r, ctx, (r.providerId ? 4 * (Number(args.count)||1) : 4) * 60_000, false);
        let finalJob = first.job;
        let finalText = first.text;
        let verifyNote = '';

        // 5.1.0: Automatic Vision Self-Critique & 1x Auto-Refine Loop (when enabled & single-image make succeeded).
        if (!finalJob.providerId && finalJob.status === 'done' && finalJob.libraryIds.length === 1 && s.prefs().visionVerify !== false && !ctx.signal.aborted) {
          const doc = app.library?.get(finalJob.libraryIds[0]);
          const bytes = doc ? app.library!.file(doc) : undefined;
          if (bytes) {
            const audit = await critiqueImage(app, promptText, bytes, ctx.signal);
            if (audit && !audit.ok && audit.score < 7 && audit.refinedPrompt) {
              // If text was mangled on local ComfyUI and a text-accurate cloud engine is ready, automatically upgrade the retry!
              const st = await s.status();
              let retryEngine = finalJob.engine;
              let retryProvId = resolved.providerId;
              if (audit.needsTextEngine && wordsOnly && (retryEngine === 'comfyui' || retryEngine === 'comfyui-cloud')) {
                if (st.openai) retryEngine = 'openai';
                else if (st.grok) retryEngine = 'grok';
              }
              try {
                const retryStarted = await s.make({ ...makeOpts, prompt: audit.refinedPrompt, engine: retryEngine, ...(retryProvId && retryEngine === 'provider' ? { providerId: retryProvId } : {}) });
                if (!('gpu' in retryStarted)) {
                  const second = await finish(retryStarted, ctx, 4 * 60_000, false);
                  if (second.job.status === 'done' && second.job.libraryIds.length) {
                    finalJob = second.job;
                    finalText = second.text;
                    verifyNote = ` (Vision-verified and automatically refined via ${retryEngine} — ready to present.)`;
                  }
                }
              } catch {
                /* keep first image if retry fails */
              }
            } else if (audit?.ok) {
              verifyNote = ` (Vision-verified ${audit.score}/10 via ${finalJob.engine} — ready to present.)`;
            }
          }
        }

        let attachedCount = 0;
        if (finalJob.status === 'done' && ctx.saveImage && ctx.attachImage) {
          for (const id of finalJob.libraryIds.slice(0, 4)) {
            const doc = app.library?.get(id);
            const b = doc ? app.library!.file(doc) : undefined;
            if (b) {
              ctx.attachImage(ctx.saveImage(b));
              attachedCount++;
            }
          }
        }
        const attachedLine =
          attachedCount > 0
            ? ' Image attached to your reply (already displayed directly in chat — do NOT call send_file or image_make again for this request, and do not add markdown image links).'
            : '';
        return `${finalText}${verifyNote}${attachedLine}`;
      },
    },
    {
      spec: {
        name: 'image_studio',
        description: 'What the Image studio has: show "status" (is a GPU host connected, its models and nodes), "styles", "characters", "workflows" (his ComfyUI workflow library) or "trainings" (trained styles).',
        parameters: { type: 'object', properties: { show: { type: 'string', enum: ['status', 'styles', 'characters', 'workflows', 'trainings'] } }, required: ['show'] },
      },
      defaultPermission: 'auto',
      interruptible: true,
      changes: false,
      isAvailable: on,
      summarize: (a) => `Image studio: ${String(a.show ?? 'status')}`,
      async run(args) {
        const s = need();
        const show = String(args.show ?? 'status');
        if (show === 'styles') return s.store.styles().map((x) => `#${x.id} ${x.name}${x.words ? `: ${x.words}` : ''}${x.lora ? ` (LoRA ${x.lora})` : ''}`).join('\n') || 'No styles yet.';
        if (show === 'characters') return s.store.characters().map(characterLine).join('\n') || 'No characters yet.';
        if (show === 'workflows') return s.store.workflows().map(workflowLine).join('\n') || 'The workflow library is empty.';
        if (show === 'trainings') return s.store.trainings().map(trainingLine).join('\n') || 'No styles trained yet.';
        const st = await s.status(true);
        if (st.gpu) return `${st.gpu.message} Connect it in Settings → Models & usage → GPU (remote ComfyUI).${st.openai ? ' OpenAI images can still make words-only pictures.' : ''}`;
        if (st.why) return st.why === 'private' ? '"Nothing leaves this computer" is on and the GPU host is another computer.' : `The GPU host is connected but ComfyUI did not answer: ${st.why}`;
        return `GPU host ${st.host?.device ?? st.host?.url ?? ''}: ${st.checkpoints.length} picture models (${st.checkpoint ?? 'none'} is used), ${st.loras.length} LoRAs, IP-Adapter ${st.ipadapter ? 'installed' : 'not installed'}, LoRA training nodes ${st.training ? 'installed' : 'not installed'}.${st.openai ? ' OpenAI images also available.' : ''}`;
      },
    },
    {
      spec: { name: 'workflow_check', description: 'Check a workflow from his library against the GPU host: missing nodes and models, in plain words.', parameters: { type: 'object', properties: { workflow: { type: 'string', description: 'Name or id.' } }, required: ['workflow'] } },
      defaultPermission: 'auto',
      interruptible: true,
      changes: false,
      isAvailable: on,
      summarize: (a) => `Check workflow ${String(a.workflow ?? '')}`,
      async run(args) {
        const s = need();
        const w = byName(s.store.workflows(), args.workflow);
        if (!w) throw new ToolError(`There is no workflow "${String(args.workflow)}" in the library.`);
        const r = await s.checkSaved(w.id);
        return 'gpu' in r ? r.gpu.message : checkText(r);
      },
    },
    {
      spec: {
        name: 'character_save',
        description: 'Keep a character for consistent pictures (companions, game art): name, description, outfit, reference pictures (Library ids) and how the look is held (method: reference = IP-Adapter from the main picture, lora = a LoRA file, words = words and a fixed seed). from_her_look: true makes her own character from her current look.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            outfit: { type: 'string' },
            pictures: { type: 'array', items: { type: 'number' }, description: 'Library picture ids, the main one first.' },
            method: { type: 'string', enum: ['reference', 'lora', 'words'] },
            lora: { type: 'string', description: 'method lora: the LoRA file as ComfyUI lists it.' },
            from_her_look: { type: 'boolean' },
          },
        },
      },
      defaultPermission: 'auto',
      isAvailable: on,
      summarize: (a) => (a.from_her_look ? 'Make her own character from her look' : `Keep the character ${String(a.name ?? '')}`),
      async run(args) {
        const s = need();
        const app = getApp();
        if (args.from_her_look) return `Saved: ${characterLine(companionCharacter(app, s.store))}`;
        const had = byName(s.store.characters(), args.name);
        const c = saveCharacter(app, s.store, { ...(had ? { id: had.id } : {}), name: args.name, ...(args.description !== undefined ? { description: args.description } : {}), ...(args.outfit !== undefined ? { outfit: args.outfit } : {}), ...(Array.isArray(args.pictures) ? { refs: args.pictures } : {}), ...(args.method ? { method: args.method } : {}), ...(args.lora !== undefined ? { lora: args.lora } : {}) });
        return `Saved: ${characterLine(c)}. A reference sheet keeps it steadier: character_sheet.`;
      },
    },
    {
      spec: { name: 'character_sheet', description: 'Draw a character reference sheet (front, side, back and three faces on one picture) on the GPU host; it is kept with the character.', parameters: { type: 'object', properties: { character: { type: 'string', description: 'Name or id.' } }, required: ['character'] } },
      defaultPermission: 'ask',
      isAvailable: on,
      summarize: (a) => `Draw a reference sheet of ${String(a.character ?? '')}`,
      async run(args, ctx) {
        const s = need();
        const c = byName(s.store.characters(), args.character);
        if (!c) throw new ToolError(`There is no character "${String(args.character)}".`);
        const r = await s.sheet(c.id);
        if ('gpu' in r) return `${r.gpu.message} Connect it in Settings → Models & usage → GPU (remote ComfyUI).`;
        return (await finish(r, ctx, 4 * 60_000)).text;
      },
    },
    {
      spec: {
        name: 'style_train',
        description: "Start training a style (a small LoRA) on the GPU host. Only trainings the owner prepared himself in Image studio → Train a style, where he picks HIS OWN pictures and gives consent, can be started; she can never pick pictures or consent for him. Without one, tell him to open Image studio → Train a style.",
        parameters: { type: 'object', properties: { training: { type: 'string', description: 'The prepared training name or id.' } }, required: ['training'] },
      },
      defaultPermission: 'ask',
      isAvailable: on,
      summarize: (a) => `Train the style ${String(a.training ?? '')} on the GPU host`,
      async run(args) {
        const s = need();
        const t = byName(s.store.trainings(), args.training);
        if (!t) return 'There is no prepared training by that name. He prepares one himself in Image studio → Train a style: he picks his own pictures and confirms they are his. Then I can start it.';
        const r = await s.train(t.id);
        if ('gpu' in r) return `${r.gpu.message} Training runs only on a connected GPU host (Settings → Models & usage → GPU (remote ComfyUI)).`;
        return `Training "${t.name}" is queued on the GPU host (${t.pictures.length} pictures, ${t.steps} steps). It shows in the jobs strip and in Image studio → Train a style; when it is done the style "${t.name}" uses the new LoRA.`;
      },
    },
    {
      spec: {
        name: 'brand_kit',
        description: "A project's brand kit (logos, colours, fonts, name, tagline, voice), used by every picture, slide deck and website she makes for it. action get, set (name, tagline, voice, logo = a Library picture id, colors {primary, secondary, accent…}, fonts {heading, body}; colours and fonts are the project's design system) or write (brand/ into the workspace).",
        parameters: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Name or id; empty = this chat’s project.' },
            action: { type: 'string', enum: ['get', 'set', 'write'] },
            name: { type: 'string' },
            tagline: { type: 'string' },
            voice: { type: 'string' },
            logo: { type: 'number' },
            colors: { type: 'object' },
            fonts: { type: 'object' },
          },
          required: ['action'],
        },
      },
      defaultPermission: 'ask',
      isAvailable: on,
      summarize: (a) => `Brand kit: ${String(a.action ?? 'get')}${a.project ? ` (${String(a.project)})` : ''}`,
      async run(args, ctx) {
        const app = getApp();
        return guard(() => {
          const p = findProject(app, args.project, ctx.conversationId);
          if (args.action === 'write') return `Wrote ${writeBrandFiles(app, p).join(', ')}.`;
          if (args.action === 'set') {
            const patch: Record<string, unknown> = {};
            for (const k of ['name', 'tagline', 'voice', 'colors', 'fonts'] as const) if (args[k] !== undefined) patch[k] = args[k];
            if (args.logo !== undefined) patch.logos = [{ role: 'main', libraryId: Number(args.logo) }, ...getBrand(app, p).logos.filter((l) => l.role !== 'main')];
            return `Saved. ${brandText(saveBrand(app, p, patch))}`;
          }
          const b = getBrand(app, p);
          return `${brandText(b)} Colours: ${Object.entries(b.colors).map(([k, v]) => `${k} ${v}`).join(', ')}. Fonts: ${b.fonts.heading} / ${b.fonts.body}. Used for: ${Object.entries(b.use).filter(([, v]) => v).map(([k]) => k).join(', ') || 'nothing'}.`;
        });
      },
    },
    {
      spec: {
        name: 'app_assets',
        description: `Game and app assets for a project, written into its workspace and shown on its Ship tab: icons (every size; sets ${ICON_SETS.join(', ')}), splash (screens; sizes ${Object.keys(SPLASH_SIZES).join(', ')}), screenshots (store sizes ${Object.keys(SHOT_SIZES).join(', ')}), sprites (a sprite sheet + atlas from frames in order), or list.`,
        parameters: {
          type: 'object',
          properties: {
            project: { type: 'string', description: 'Name or id; empty = this chat’s project.' },
            action: { type: 'string', enum: ['icons', 'splash', 'screenshots', 'sprites', 'list'] },
            picture: { type: 'number', description: 'icons, splash: the Library picture (a logo).' },
            pictures: { type: 'array', items: { type: 'number' }, description: 'screenshots, sprites: Library pictures in order.' },
            sets: { type: 'array', items: { type: 'string' } },
            sizes: { type: 'array', items: { type: 'string' } },
            name: { type: 'string', description: 'sprites: the sheet name.' },
            cell: { type: 'number', description: 'sprites: cell size in pixels.' },
          },
          required: ['action'],
        },
      },
      defaultPermission: 'ask',
      isAvailable: on,
      summarize: (a) => `App assets: ${String(a.action ?? 'list')}${a.project ? ` (${String(a.project)})` : ''}`,
      async run(args, ctx) {
        const app = getApp();
        return guard(() => {
          const p = findProject(app, args.project, ctx.conversationId);
          const pics = Array.isArray(args.pictures) ? (args.pictures as unknown[]).map(Number) : [];
          const say = (r: { files: string[] }) => `Made ${r.files.length} files (on the project's Ship tab), e.g. ${r.files.slice(0, 4).join(', ')}.`;
          if (args.action === 'icons') return say(makeIcons(app, p, Number(args.picture), Array.isArray(args.sets) ? (args.sets as IconSet[]) : undefined));
          if (args.action === 'splash') return say(makeSplash(app, p, Number(args.picture), Array.isArray(args.sizes) ? (args.sizes as SplashSize[]) : undefined));
          if (args.action === 'screenshots') return say(makeScreenshots(app, p, pics, Array.isArray(args.sizes) ? (args.sizes as ShotSize[]) : ['play-phone', 'ios-6.9']));
          if (args.action === 'sprites') return say(makeSpriteSheet(app, p, pics, { ...(typeof args.name === 'string' ? { name: args.name } : {}), ...(args.cell ? { cell: Number(args.cell) } : {}) }));
          return assetsText(assetRuns(app, p.id));
        });
      },
    },
  ];
}
