import type { AppContext } from '../chat.ts';
import { creationsFor } from '../creating/creations.ts';
import { ToolError } from '../tools/types.ts';
import { authorizedBasalt, nativeInput } from './basalt-access.ts';
import { validateBasaltImage } from './basalt.ts';
import type { ImageStudio, StudioJob } from './studio.ts';
import { mediaAskProblem } from '../media-studio.ts';
import { isLoopbackHost } from '../net-guard.ts';
import { platformProject } from '../platform/common.ts';

const starting = new WeakMap<object, Set<string>>();
const running = new WeakMap<object, Map<string, StudioJob>>();
const edits =
  /\b(?:change|replace|remove|widen|combine|merge|expand|extend|edit|restyle|turn|paint over|make (?:it|that|the|him|her)|put|add|give|keep|instead|variation|versions?|wider|another|use|swap|go back)\b/i;
const generate =
  /\b(?:draw|generate|create|design|render|make|paint|illustrate)\b.*\b(?:logos?|photo(?:graph)?s?|images?|pictures?|portraits?|paintings?|illustrations?|posters?|scenes?)\b|^(?:please )?(?:draw|illustrate|paint) /i;

// A conservative fast path for local image turns. Other requests use the ordinary assistant and its tools.
export function imageTurn(text: string, hasImage: boolean) {
  if (
    /^(?:what|why|how|where|when|describe|analy[sz]e|explain|tell me|identify|compare|is |does |do |show me how|can you explain)\b/i.test(text) ||
    /\b(?:don't|do not|without generating|prompt for|how to)\b/i.test(text)
  )
    return false;
  if (
    /\b(?:code|file|script|calendar|setting|database|function|bug|email|list|reminder|recipe|explanation|summary|example|project|title|password|account|address|message)\b/i.test(
      text,
    ) &&
    !generate.test(text)
  )
    return false;
  return (
    generate.test(text) ||
    (hasImage && edits.test(text) && !/^(?:give me|add to|make a (?!variation|version|copy)|keep going|use the tool)\b/i.test(text))
  );
}

function upload(app: AppContext, cid: string, data: string) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]{1,8000000}={0,2})$/.exec(data);
  if (!m || !app.library) throw new ToolError('Use a still PNG, JPEG or WebP photo up to 6 MB.');
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.toString('base64') !== m[2] || validateBasaltImage(bytes).mime !== 'image/' + m[1]) throw new ToolError('Invalid photograph.');
  const doc = app.library.add({ bytes, name: 'Photo.' + m[1], keep: false, origin: 'chat', learn: false, conversationId: cid });
  app.library.setRead(doc.id, { kind: 'image', title: 'Photo', parts: [], warnings: [] });
  return doc.id;
}
export async function basaltChat(app: AppContext, s: ImageStudio, x: Record<string, unknown>) {
  const cid = String(x.conversationId ?? '');
  const conv = app.store.getConversation(cid);
  if (!conv || conv.partner || conv.channel !== 'web' || conv.archivedAt || conv.mode !== 'chat') throw new ToolError('Use an active personal chat.');
  if (conv.projectId) platformProject(app, conv.projectId);
  const prompt = String(x.prompt ?? '').trim();
  if (!prompt || prompt.length > 4000) throw new ToolError('Describe the image in up to 4,000 characters.');
  const photos = x.photos ?? [];
  if (!Array.isArray(photos) || photos.length > 3 || photos.some((v) => typeof v !== 'string'))
    throw new ToolError('Choose one source and up to two references.');
  const prior = app.store.messages(cid);
  const results = prior.flatMap((m) =>
    m.role === 'assistant' && Array.isArray(m.meta?.nativePictures) ? (m.meta.nativePictures.filter(Number.isSafeInteger) as number[]) : [],
  );
  const lastPhotos = prior.findLast((m) => m.role === 'user' && Array.isArray(m.meta?.images) && m.meta.images.length)?.meta?.images as
    | string[]
    | undefined;
  const uploaded = prior.flatMap((m) =>
    m.role === 'user' && Array.isArray(m.meta?.nativePictures) ? (m.meta.nativePictures.filter(Number.isSafeInteger) as number[]) : [],
  );
  const usePrior =
    !photos.length &&
    !x.native &&
    !!lastPhotos?.length &&
    (/\b(?:uploaded|attached|my (?:photo|picture))\b/i.test(prompt) || (!results.length && !uploaded.length && edits.test(prompt)));
  const preferred = s.preferred();
  const pid = String(x.providerId || preferred || '');
  if (!pid || (x.automatic && !imageTurn(prompt, !!(photos.length || results.length || uploaded.length || usePrior)))) return { skip: true };
  const auth = authorizedBasalt(app, pid, !!photos.length || usePrior, !!x.automatic);
  if (conv.private && !isLoopbackHost(new URL(auth.config.baseUrl).hostname))
    throw new ToolError('Private chats require a server-local image provider.');
  const active = running.get(app.store.db) ?? new Map<string, StudioJob>();
  running.set(app.store.db, active);
  const current = active.get(cid);
  if (current) {
    if (current.prompt === prompt) return { job: s.job(current.id) };
    throw new ToolError('Wait for the current image or cancel it first.');
  }
  const requestId = typeof x.requestId === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(x.requestId) ? x.requestId : undefined;
  if (requestId && prior.some((m) => m.meta?.nativeRequest === requestId))
    throw new ToolError('That request was already submitted. Check this chat before trying again.');
  const native = nativeInput(x.native ?? {});
  if (usePrior && lastPhotos) {
    if (lastPhotos.length > 3) throw new ToolError('Which photos should I use? Select the original and up to two references.');
    for (const id of lastPhotos) {
      const file = app.uploads?.load(id);
      if (!file) throw new ToolError('That attachment has expired. Please attach it again.');
      photos.push('data:' + file.mime + ';base64,' + file.data);
    }
  }
  const variant = Number(x.variationId);
  if (x.variationId !== undefined && !results.includes(variant)) throw new ToolError('Choose a version in this conversation.');
  const previous =
    variant ||
    (/\b(?:first (?:one|version|picture|image)|original version)\b/i.test(prompt)
      ? results[0]
      : /\bsecond (?:version|one|picture|image)\b/i.test(prompt)
        ? results[1]
        : results.at(-1));
  const photoRef = /\b(?:reference|face|person|portrait|same (?:person|character)|combine|together|two photo|uploaded)\b/i.test(prompt);
  const wantsPrevious = /\b(?:previous|earlier|last|just (?:created|made)|first version|second version|go back)\b/i.test(prompt);
  const edit = edits.test(prompt) && !generate.test(prompt);
  if (wantsPrevious && !previous && !native.sourceId && !photos.length)
    throw new ToolError('Which earlier picture should I use? Attach it or select it in this chat.');
  const why = mediaAskProblem(app, prompt, { fromPicture: !!(photos.length || native.sourceId || native.referenceIds?.length || edit) });
  if (why) throw new ToolError(why);
  if (
    !photos.length &&
    !native.sourceId &&
    uploaded.length &&
    /\b(?:original photo|original picture|original image|first photo|second photo)\b/i.test(prompt)
  ) {
    native.sourceId = uploaded[/\bsecond photo\b/i.test(prompt) ? 1 : 0];
    if (!native.sourceId) throw new ToolError('Which photo should I use? Please attach it.');
  }
  if (
    !photos.length &&
    uploaded.length &&
    /\b(?:my reference|reference photo|second photo as (?:the )?reference)\b/i.test(prompt) &&
    !native.referenceIds
  ) {
    const ref = uploaded.at(-1)!;
    if (native.sourceId === ref) native.sourceId = previous;
    native.referenceIds = [ref];
  }
  if (
    photos.length > 1 &&
    /\b(?:first (?:photo|picture|image) as (?:the )?reference|second (?:photo|picture|image) as (?:the )?(?:original|source))\b/i.test(prompt)
  ) {
    [photos[0], photos[1]] = [photos[1], photos[0]];
  }
  if (photos.length > 1 && /\b(?:combine|merge|together|two photographs|both photos)\b/i.test(prompt) && !native.sourceId) x.referencesOnly = true;
  const attached = photos.map((v) => upload(app, cid, v));
  let refs = native.referenceIds ?? [];
  const original = [...attached];
  if (!native.sourceId && !x.referencesOnly && (wantsPrevious || (edit && !attached.length && !refs.length))) native.sourceId = previous;
  if (attached.length && !native.sourceId && !x.referencesOnly && !(generate.test(prompt) && photoRef)) native.sourceId = attached.shift();
  refs = [...refs, ...attached];
  if (!refs.length && /\bsame (?:person|character)\b/i.test(prompt) && previous && !native.sourceId) refs.push(previous);
  if (refs.length > 2) throw new ToolError('Which two photos should I use as references?');
  if (refs.length) native.referenceIds = refs;
  if (edit && !native.sourceId && !refs.length && !x.characterId && !variant)
    throw new ToolError('Which photo should I change? Attach it or select an earlier image.');
  if (native.sourceId && /\b(?:wider|widen|expand|extend)\b/i.test(prompt)) {
    native.expand = true;
    native.dimensions ??= '1536x1024';
  }
  const reuse =
    !!variant ||
    (!wantsPrevious && /\b(?:same settings|another one|versions?|variation)\b/i.test(prompt) && previous && !original.length && !x.native);
  const row = reuse ? creationsFor(app).byRef('other', 'library:' + previous) : undefined;
  if (reuse) {
    if (row?.conversationId !== cid || !row.params.native || row.params.providerId !== pid)
      throw new ToolError('Select the earlier image in History to reuse its settings.');
    delete native.sourceId;
    Object.assign(native, nativeInput(row.params.native));
  }
  const count = Number(
    x.count ??
      (/\b(?:three|3) (?:different )?(?:images|versions|variations|pictures)\b/i.test(prompt)
        ? 3
        : /\b(?:two|2) (?:different )?(?:images|versions|variations|pictures)\b/i.test(prompt)
          ? 2
          : 1),
  );
  const pending = starting.get(app.store.db) ?? new Set<string>();
  if (pending.has(cid)) throw new ToolError('An image request is starting. Please wait.');
  starting.set(app.store.db, pending);
  pending.add(cid);
  const job = await s
    .make({
      providerId: pid,
      engine: 'provider',
      composed: !!reuse,
      prompt: reuse && row ? row.prompt : prompt,
      native,
      conversationId: cid,
      automatic: !!x.automatic,
      count,
      ...(x.characterId ? { characterId: Number(x.characterId) } : {}),
      ...(conv.projectId ? { projectId: conv.projectId } : {}),
    })
    .finally(() => pending.delete(cid));
  if ('gpu' in job) throw new ToolError('Image provider unavailable.');
  active.set(cid, { ...job, prompt });
  app.store.addMessage(cid, 'user', prompt, { nativePictures: original, nativeRequest: requestId, nativeJob: job.id });
  void (async () => {
    try {
      const end = await s.wait(job.id, 16 * 60_000);
      const now = app.store.getConversation(cid);
      if (!now || now.partner || now.channel !== 'web' || !app.store.messages(cid).some((m) => m.meta?.nativeJob === job.id)) return;
      const message =
        end.status === 'done'
          ? 'Image ready.'
          : (end.error ?? (end.status === 'cancelled' ? 'Stopped waiting. The engine may still finish.' : 'Check Image Studio for the result.'));
      app.store.addMessage(cid, 'assistant', message, {
        nativePictures: end.libraryIds,
        nativeParent: native.sourceId,
        nativeStatus: end.status,
        nativeFinished: job.id,
      });
    } finally {
      active.delete(cid);
    }
  })().catch(() => active.delete(cid));
  return { job };
}
