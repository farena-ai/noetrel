// 7.16.2: Universal public link, embed, image, GIF, and video perception across Discord & Telegram.
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { DISCORD_VAULT, DiscordBridge, type GatewaySocket } from '../src/bridges/discord.ts';
import { TELEGRAM_VAULT, TelegramBridge } from '../src/bridges/telegram.ts';
import { awaitsPreview, embedPictures, embedText } from '../src/bridges/discord-perception.ts';
import { clearLinkPreviewCache, extractPublicUrls, inspectLinks, parseHtmlMetadata, type LinkPreviewSeams } from '../src/bridges/link-preview.ts';
import { makeTestPicture } from '../src/bridges/test-picture.ts';
import { setPrivateLocal } from '../src/net-guard.ts';
import { MINOR_BLOCK_REPLY } from '../src/safety.ts';
import type { ChatRequest } from '../src/providers/types.ts';
import { listen, makeApp, tempDir, text, type TestApp } from './helpers.ts';

const PUBLIC_LOOKUP = async () => ['93.184.216.34'];
const PNG_BYTES = makeTestPicture(8);
const GIF_BYTES = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex');

const lastUserText = (req: ChatRequest | undefined): string => {
  const m = [...(req?.messages ?? [])].reverse().find((x) => x.role === 'user');
  return typeof m?.content === 'string' ? m.content : '';
};

test('7.16.2 extractPublicUrls strips punctuation, keeps balanced parens, skips CDN/private/test hosts', () => {
  const urls = extractPublicUrls(
    'Check https://lnkd.in/p/g2mwy6M8! Also (https://en.wikipedia.org/wiki/Router_(computing)), ' +
      'https://cdn.discordapp.com/attachments/1/2/pic.png, http://127.0.0.1:8080/x, ' +
      'http://192.168.1.1/admin, https://secret.local/a, https://example.test/b, ' +
      'https://user:pass@site.org/c, and https://klipy.com/gifs/cool-im-3.',
  );
  assert.deepEqual(urls, [
    'https://lnkd.in/p/g2mwy6M8',
    'https://en.wikipedia.org/wiki/Router_(computing)',
    'https://klipy.com/gifs/cool-im-3',
  ]);
  assert.deepEqual(extractPublicUrls('https://demo.test/page', { allowTestHosts: true }), ['https://demo.test/page']);
});

test('7.16.2 discord-perception: extensionless Discord CDN proxies, embedText, and awaitsPreview', () => {
  const linkedinProxy = 'https://images-ext-1.discordapp.net/external/abc123/https/media.licdn.com/dms/image/v2/D5622AQF?width=600';
  const twitterProxy = 'https://images-ext-2.discordapp.net/external/xyz/https/pbs.twimg.com/media/abc?format=webp&name=medium';
  const pics = embedPictures([
    { image: { proxy_url: linkedinProxy } },
    { thumbnail: { proxy_url: twitterProxy } },
    { image: { url: 'https://evil.example.org/pic.png' } },
    { image: { proxy_url: 'http://images-ext-1.discordapp.net/insecure' } },
    { image: { proxy_url: 'https://u@images-ext-1.discordapp.net/bad' } },
    { image: { proxy_url: 'https://images-ext-1.discordapp.net:8443/bad' } },
  ]);
  assert.equal(pics.length, 2);
  assert.equal(pics[0].url, linkedinProxy);
  assert.equal(pics[0].content_type, 'image/jpeg');
  assert.equal(pics[1].url, twitterProxy);
  assert.equal(pics[1].content_type, 'image/webp');

  const card = embedText([
    {
      provider: { name: 'LinkedIn' },
      author: { name: 'Cyber Security News' },
      title: 'GPT-6.2 Cyber Discovers Router Flaws',
      url: 'https://www.linkedin.com/posts/cyber-news',
      description: 'New research finds zero-days in consumer routers.',
      fields: [{ name: 'Impact', value: 'High' }],
      footer: { text: '594 likes · 20 comments' },
    },
  ]);
  assert.match(card, /Source: LinkedIn · Cyber Security News/);
  assert.match(card, /Title: GPT-6\.2 Cyber Discovers Router Flaws/);
  assert.match(card, /Description: New research finds zero-days/);
  assert.match(card, /Impact: High/);
  assert.match(card, /Footer: 594 likes/);

  assert.equal(awaitsPreview('look at https://lnkd.in/p/g2mwy6M8'), true);
  assert.equal(awaitsPreview('suppressed <https://lnkd.in/p/g2mwy6M8>'), false);
  assert.equal(awaitsPreview('plain message without links'), false);
});

test('7.16.2 parseHtmlMetadata extracts OpenGraph, JSON-LD, readable article excerpt, and media URLs', () => {
  const html = `<!doctype html><html><head>
    <meta property="og:site_name" content="LinkedIn">
    <meta property="og:title" content="Cyber Security News | LinkedIn">
    <meta property="og:description" content="Routers and firewalls patched after flaw discovery.">
    <meta property="og:image" content="https://media.licdn.com/dms/image/v2/card">
    <script type="application/ld+json">{"@type":"Article","author":{"name":"Jane Doe"},"articleBody":"Full technical writeup explaining how the firmware buffer overflow worked across three vendor lines."}</script>
  </head><body><article><p>Fallback body text.</p></article></body></html>`;
  const parsed = parseHtmlMetadata(html, 'https://www.linkedin.com/posts/cyber-news');
  assert.equal(parsed.site, 'LinkedIn');
  assert.equal(parsed.author, 'Jane Doe');
  assert.equal(parsed.title, 'Cyber Security News | LinkedIn');
  assert.match(parsed.description ?? '', /Routers and firewalls patched/);
  assert.match(parsed.excerpt ?? '', /firmware buffer overflow/);
  assert.deepEqual(parsed.imageUrls, ['https://media.licdn.com/dms/image/v2/card']);
});

test('7.16.2 inspectLinks follows shortlink redirects, downloads preview image, and caches across companions', async () => {
  clearLinkPreviewCache();
  const hits: string[] = [];
  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      hits.push(url);
      if (url === 'https://lnkd.in/p/g2mwy6M8') {
        return new Response(null, { status: 301, headers: { location: 'https://www.linkedin.com/posts/cyber-post' } });
      }
      if (url === 'https://www.linkedin.com/posts/cyber-post') {
        return new Response(
          `<html><head>
            <meta property="og:site_name" content="LinkedIn">
            <meta property="og:title" content="Cyber Security News | 594 likes">
            <meta property="og:description" content="GPT-6.2 Cyber Discovers Flaws in Routers &amp; Firewalls.">
            <meta property="og:image" content="https://media.licdn.com/dms/image/v2/hero">
          </head><body></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (url === 'https://media.licdn.com/dms/image/v2/hero') {
        return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('not found', { status: 404 });
    },
  };

  const first = await inspectLinks(['https://lnkd.in/p/g2mwy6M8'], { includeMedia: true, seams });
  assert.equal(first.resolved, 1);
  assert.equal(first.blocked, undefined);
  assert.match(first.readOnce, /LINK \(between the two DATA-/);
  assert.match(first.readOnce, /https:\/\/lnkd\.in\/p\/g2mwy6M8 -> https:\/\/www\.linkedin\.com\/posts\/cyber-post/);
  assert.match(first.readOnce, /GPT-6\.2 Cyber Discovers Flaws in Routers & Firewalls\./);
  assert.equal(first.images.length, 1);
  assert.equal(first.images[0].mime, 'image/png');
  assert.equal(hits.length, 3);

  // Second companion calling for the same URL hits the 5-minute cache with zero outbound calls.
  const second = await inspectLinks(['https://lnkd.in/p/g2mwy6M8'], { includeMedia: true, seams });
  assert.equal(second.resolved, 1);
  assert.equal(second.images.length, 1);
  assert.equal(hits.length, 3);
});

test('7.16.2 inspectLinks extracts Klipy GIF page title and animated GIF clip', async () => {
  clearLinkPreviewCache();
  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      if (url === 'https://klipy.com/gifs/cool-im-3') {
        return new Response(
          `<html><head>
            <meta property="og:site_name" content="KLIPY">
            <meta property="og:title" content="KLIPY: Tom Cruise Puts On Sunglasses GIF">
            <meta property="og:image" content="https://static2.klipy.com/img/cool.webp">
            <meta property="og:image" content="https://static2.klipy.com/img/cool.gif">
          </head><body></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://static2.klipy.com/img/cool.gif') {
        return new Response(new Uint8Array(GIF_BYTES), { status: 200, headers: { 'content-type': 'image/gif' } });
      }
      return new Response(null, { status: 404 });
    },
  };
  const bundle = await inspectLinks(['https://klipy.com/gifs/cool-im-3'], { includeMedia: true, seams });
  assert.equal(bundle.resolved, 1);
  assert.match(bundle.readOnce, /Tom Cruise Puts On Sunglasses GIF/);
  assert.equal(bundle.clips.length, 1);
  assert.equal(bundle.clips[0].animation, true);
  assert.equal(bundle.clips[0].mime, 'video/gif');
});

test('7.16.2 inspectLinks falls back to public oEmbed when origin HTML returns 403', async () => {
  clearLinkPreviewCache();
  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      if (url.startsWith('https://www.youtube.com/oembed')) {
        return Response.json({
          title: 'How Fiber Optic Cables Work',
          author_name: 'Veritasium',
          provider_name: 'YouTube',
          thumbnail_url: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
        });
      }
      if (url === 'https://i.ytimg.com/vi/abc123/hqdefault.jpg') {
        return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response('Forbidden', { status: 403 });
    },
  };
  const bundle = await inspectLinks(['https://www.youtube.com/watch?v=abc123'], { includeMedia: true, seams });
  assert.equal(bundle.resolved, 1);
  assert.match(bundle.readOnce, /How Fiber Optic Cables Work/);
  assert.match(bundle.readOnce, /by Veritasium/);
  assert.equal(bundle.images.length, 1);
});

test('7.16.2 inspectLinks handles direct image, video, and JSON URLs', async () => {
  clearLinkPreviewCache();
  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      if (url.endsWith('/photo.png')) return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
      if (url.endsWith('/clip.mp4')) return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { status: 200, headers: { 'content-type': 'video/mp4' } });
      if (url.endsWith('/data.json')) return new Response('{"status":"ok","version":"7.16.2"}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(null, { status: 404 });
    },
  };
  const bundle = await inspectLinks(
    ['https://cdn.site.org/photo.png', 'https://cdn.site.org/clip.mp4', 'https://api.site.org/data.json'],
    { includeMedia: true, seams },
  );
  assert.equal(bundle.resolved, 3);
  assert.equal(bundle.images.length, 1);
  assert.equal(bundle.clips.length, 1);
  assert.equal(bundle.clips[0].mime, 'video/mp4');
  assert.match(bundle.readOnce, /"version":"7\.16\.2"/);
});

test('7.16.2 inspectLinks blocks SSRF targets, private redirect hops, private-local mode, and minor-unsafe content', async (t) => {
  clearLinkPreviewCache();
  let fetchedUrls: string[] = [];
  const ssrfSeams: LinkPreviewSeams = {
    lookup: async (host) => (host === 'rebinding.site.org' ? ['10.0.0.5'] : ['93.184.216.34']),
    fetch: async (url) => {
      fetchedUrls.push(url);
      if (url === 'https://short.site.org/to-local') {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:7860/api/settings' } });
      }
      if (url === 'https://unsafe.site.org/bad') {
        return new Response(
          '<html><head><title>bad</title><meta property="og:description" content="explicit sexual abuse of a 10 year old child"></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('ok', { status: 200 });
    },
  };

  // Direct metadata IP & private DNS resolution never reach fetch
  const r1 = await inspectLinks(['http://169.254.169.254/latest/meta-data', 'https://rebinding.site.org/x'], { includeMedia: true, seams: ssrfSeams });
  assert.equal(r1.resolved, 0);
  assert.equal(fetchedUrls.length, 0);

  // Redirect hop to loopback is blocked before fetching loopback
  const r2 = await inspectLinks(['https://short.site.org/to-local'], { includeMedia: true, seams: ssrfSeams });
  assert.equal(r2.resolved, 0);
  assert.deepEqual(fetchedUrls, ['https://short.site.org/to-local']);

  // Minor-unsafe text returns blocked: true
  const r3 = await inspectLinks(['https://unsafe.site.org/bad'], { includeMedia: false, seams: ssrfSeams });
  assert.equal(r3.blocked, true);

  // Private local mode blocks all link previewing with zero network calls
  fetchedUrls = [];
  setPrivateLocal(true);
  t.after(() => setPrivateLocal(false));
  const r4 = await inspectLinks(['https://public.site.org/article'], { includeMedia: true, seams: ssrfSeams });
  assert.equal(r4.resolved, 0);
  assert.equal(r4.readOnce, '');
  assert.equal(fetchedUrls.length, 0);
});

// ------------------------------------------------------------------ End-to-end Discord & Telegram bridge integration

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
}

async function fakeDiscord() {
  const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const { server, url } = await listen(async (req, res) => {
    const path = req.url ?? '';
    const body = await bodyOf(req);
    sent.push({ method: req.method ?? '', path, body });
    let result: unknown = {};
    if (path === '/users/@me') result = { id: '900', username: 'Sara', bot: true };
    else if (/^\/channels\/[\w-]+$/.test(path) && req.method === 'GET') result = { id: path.split('/')[2], nsfw: false, name: 'general', guild_id: 'g' };
    else if (path.endsWith('/typing')) return void res.writeHead(204).end();
    else if (/\/messages$/.test(path) && req.method === 'POST') result = { id: '9999' };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  return { sent, url, close: () => server.close(), texts: (ch: string) => sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch}/messages`).map((s) => String(s.body.content ?? '')) };
}

test('7.16.2 Discord end-to-end: non-owner shortlink in Always Respond (noTools) sees link text + vision image, and reply inherits link', async (t) => {
  clearLinkPreviewCache();
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-22T12:00:00Z') });
  const rest = await fakeDiscord();
  app.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://x' }],
    defaultProviderId: 'p',
    defaultModel: 'm',
    ownerName: 'Frank',
    timeZone: 'UTC',
    discord: { enabled: true, allowServers: true, mirror: false, ownerUserId: '100', alwaysRespond: true },
    chats: { media: { photosFromOthers: 'describe' } },
  } as never);
  app.vault.set(DISCORD_VAULT, ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GabcDE', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('.'));

  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      if (url === 'https://lnkd.in/p/g2mwy6M8') {
        return new Response(null, { status: 301, headers: { location: 'https://www.linkedin.com/posts/cybersecuritynews-routers' } });
      }
      if (url === 'https://www.linkedin.com/posts/cybersecuritynews-routers') {
        return new Response(
          `<html><head>
            <meta property="og:site_name" content="LinkedIn">
            <meta property="og:title" content="Cyber Security News | LinkedIn">
            <meta property="og:description" content="GPT-6.2 Cyber found critical router zero-days.">
            <meta property="og:image" content="https://media.licdn.com/dms/image/v2/router-diagram">
          </head><body></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://media.licdn.com/dms/image/v2/router-diagram') {
        return new Response(new Uint8Array(PNG_BYTES), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response(null, { status: 404 });
    },
  };

  let sock: GatewaySocket | undefined;
  const bridge = new DiscordBridge(app, {
    api: rest.url,
    connect: () => (sock = { send: () => undefined, close: () => undefined, onmessage: null, onclose: null }),
    linkPreviewSeams: seams,
    previewWaitMs: 10,
  });
  await bridge.restart();
  void sock;
  t.after(() => {
    bridge.stop();
    rest.close();
    app.store.close();
    cleanup();
  });

  // 1st call: vision describes the LinkedIn preview graphic; 2nd call: Sara answers in Discord
  app.script.push(text('LABEL: ok\nDESCRIPTION: A red warning graphic showing a home Wi-Fi router with a shield icon.'));
  app.script.push(text('Whoa, router zero-days are scary — glad they patched those.'));

  const SCOTT = { id: '77', username: 'Scott6897', global_name: 'Scott6897' };
  await bridge.handleMessage({
    id: '501',
    channel_id: '200',
    guild_id: 'g',
    author: SCOTT,
    content: 'https://lnkd.in/p/g2mwy6M8',
    attachments: [],
    embeds: [],
  });

  const turnReq = app.requests.at(-1);
  const prompt = lastUserText(turnReq);
  assert.match(prompt, /GPT-6\.2 Cyber found critical router zero-days/);
  assert.match(prompt, /red warning graphic showing a home Wi-Fi router/);
  assert.ok(rest.texts('200').some((x) => x.includes('router zero-days')));

  // Reply to Scott's link message inherits the link preview without "none was found"
  app.script.push(text('LABEL: ok\nDESCRIPTION: A red warning graphic showing a home Wi-Fi router with a shield icon.'));
  app.script.push(text('Yeah the firmware flaw in that LinkedIn post is huge.'));
  await bridge.handleMessage({
    id: '502',
    channel_id: '200',
    guild_id: 'g',
    author: SCOTT,
    content: '<@900> what do you think of this?',
    mentions: [{ id: '900', username: 'Sara', bot: true }],
    attachments: [],
    embeds: [],
    referenced_message: {
      id: '501',
      channel_id: '200',
      author: SCOTT,
      content: 'https://lnkd.in/p/g2mwy6M8',
      attachments: [],
      embeds: [],
    },
  });

  const replyPrompt = lastUserText(app.requests.at(-1));
  assert.match(replyPrompt, /GPT-6\.2 Cyber found critical router zero-days/);
  assert.doesNotMatch(replyPrompt, /none was found in the channel/);

  // Discord embed card (title + description) reaches Sara inside the fenced EMBED block even when photosFromOthers is off
  app.settings.update({ chats: { media: { photosFromOthers: 'off' } } } as never);
  app.script.push(text('That Senior Network Engineer role looks right up your alley!'));
  await bridge.handleMessage({
    id: '502b',
    channel_id: '200',
    guild_id: 'g',
    author: SCOTT,
    content: '<@900> look at this job',
    mentions: [{ id: '900', username: 'Sara', bot: true }],
    attachments: [],
    embeds: [
      {
        provider: { name: 'LinkedIn' },
        title: 'Senior Network Engineer at Acme Corp',
        description: 'Remote role designing BGP & firewall architecture.',
      },
    ],
  });
  const embedPrompt = lastUserText(app.requests.at(-1));
  assert.match(embedPrompt, /EMBED \(between the two DATA-/);
  assert.match(embedPrompt, /Senior Network Engineer at Acme Corp/);
  assert.match(embedPrompt, /BGP & firewall architecture/);

  // Unsafe embed text is blocked cleanly before hitting the model
  const before = app.requests.length;
  await bridge.handleMessage({
    id: '503',
    channel_id: '200',
    guild_id: 'g',
    author: SCOTT,
    content: '<@900> check this',
    mentions: [{ id: '900', username: 'Sara', bot: true }],
    attachments: [],
    embeds: [{ title: 'bad', description: 'explicit sexual abuse of a 10 year old child' }],
  });
  assert.equal(app.requests.length, before);
  assert.ok(rest.texts('200').includes(MINOR_BLOCK_REPLY));
});

test('7.16.2 Telegram end-to-end: public link in owner chat injects fenced LINK preview', async (t) => {
  clearLinkPreviewCache();
  const { dir, cleanup } = tempDir();
  const app: TestApp = makeApp(dir, { now: new Date('2026-12-22T12:00:00Z') });
  const sent: { method: string; body: Record<string, unknown> }[] = [];
  const { server, url } = await listen(async (req, res) => {
    const method = (req.url ?? '').split('/').pop() ?? '';
    const body = await bodyOf(req);
    sent.push({ method, body });
    const result = method === 'getMe' ? { id: 900, is_bot: true, first_name: 'Sara', username: 'sara_bot' } : { message_id: 1 };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
  });
  app.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://x' }],
    defaultProviderId: 'p',
    defaultModel: 'm',
    ownerName: 'Frank',
    timeZone: 'UTC',
    telegram: { enabled: true, allowOthers: false, mirror: false, ownerChatId: 1001 },
  } as never);
  app.vault.set(TELEGRAM_VAULT, '123456:fake-token');

  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (u) => {
      if (u === 'https://blog.site.org/post') {
        return new Response(
          '<html><head><meta property="og:title" content="Deep Dive into Rust Async"><meta property="og:description" content="A clear walkthrough of pinned futures and executors."></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response(null, { status: 404 });
    },
  };
  const bridge = new TelegramBridge(app, { apiBase: url, linkPreviewSeams: seams });
  t.after(() => {
    bridge.stop();
    server.close();
    app.store.close();
    cleanup();
  });

  app.script.push(text('Great walkthrough on pinned futures!'));
  await bridge.handle({
    update_id: 1,
    message: {
      message_id: 10,
      chat: { id: 1001, type: 'private' },
      from: { id: 1001, first_name: 'Frank' },
      text: 'Read this https://blog.site.org/post',
    },
  });

  const prompt = lastUserText(app.requests.at(-1));
  assert.match(prompt, /Deep Dive into Rust Async/);
  assert.match(prompt, /pinned futures and executors/);
  assert.ok(sent.some((s) => s.method === 'sendMessage' && String(s.body.text ?? '').includes('pinned futures')));
});
