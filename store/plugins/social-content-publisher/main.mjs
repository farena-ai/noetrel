import { plugin } from './sara-plugin.mjs';

const KEY = 'campaigns-v1';
const LIMITS = { x: 280, bluesky: 300, mastodon: 500, linkedin: 3000, newsletter: 20000 };

function splitThread(text, limit) {
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('text is required.');
  const reserve = 8; // room for " (1/12)"
  const max = Math.max(40, limit - reserve);
  const paras = clean.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  for (const para of paras) {
    if (para.length <= max) { chunks.push(para); continue; }
    const sentences = para.split(/(?<=[.!?])\s+/);
    let cur = '';
    for (const s of sentences) {
      if (!cur) {
        if (s.length <= max) cur = s;
        else {
          for (let i = 0; i < s.length; i += max) chunks.push(s.slice(i, i + max).trim());
        }
      } else if ((cur + ' ' + s).length <= max) {
        cur += ' ' + s;
      } else {
        chunks.push(cur);
        cur = s.length <= max ? s : s.slice(0, max);
      }
    }
    if (cur) chunks.push(cur);
  }
  const total = chunks.length;
  return total > 1 ? chunks.map((c, i) => `${c} (${i + 1}/${total})`) : chunks;
}

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && Array.isArray(raw.campaigns) ? raw : { version: 1, campaigns: [] };
}
async function save(sara, state) {
  if (state.campaigns.length > 40) state.campaigns = state.campaigns.slice(-40);
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not save campaign.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'draft_thread') {
    const platform = Object.hasOwn(LIMITS, args.platform) ? args.platform : 'x';
    const limit = LIMITS[platform];
    const posts = splitThread(args.text, limit);
    const links = [...String(args.text ?? '').matchAll(/https?:\/\/\S+/g)].map((m) => m[0]);
    const overLimit = posts.filter((p) => p.length > limit).length;
    const campaign = {
      id: `cmp_${Date.now().toString(36)}_${state.campaigns.length + 1}`,
      title: String(args.title ?? `${platform} draft`).slice(0, 120),
      platform,
      limit,
      posts,
      links,
      overLimit,
      published: false,
      createdAt: new Date().toISOString(),
    };
    if (args.save !== false) {
      state.campaigns.push(campaign);
      await save(sara, state);
    }
    return {
      content: JSON.stringify({ status: 'draft-ready-approval-required', campaign }),
      card: { title: `${platform.toUpperCase()} Draft (${posts.length} post${posts.length === 1 ? '' : 's'})`, lines: [`Title: ${campaign.title} · Links: ${links.length} · Not published (review first)`] },
    };
  }
  if (op === 'validate') {
    const platform = Object.hasOwn(LIMITS, args.platform) ? args.platform : 'x';
    const limit = LIMITS[platform];
    const posts = Array.isArray(args.posts) ? args.posts.map(String) : [String(args.text ?? '')];
    const checks = posts.map((p, i) => ({ index: i + 1, length: p.length, ok: p.length > 0 && p.length <= limit, remaining: limit - p.length }));
    return { content: JSON.stringify({ platform, limit, allOk: checks.every((c) => c.ok), checks }) };
  }
  if (op === 'list') {
    return { content: JSON.stringify({ campaigns: state.campaigns.map(({ id, title, platform, posts, createdAt }) => ({ id, title, platform, postCount: posts.length, createdAt })) }) };
  }
  if (op === 'delete') {
    const id = String(args.id ?? '');
    state.campaigns = state.campaigns.filter((c) => c.id !== id);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'deleted', id }) };
  }
  throw new Error('operation must be draft_thread, validate, list or delete.');
}

plugin({
  tools: [{
    name: 'compose',
    description: 'HITL-safe multi-platform social/content composer: draft_thread (auto-splits for x/bluesky/mastodon/linkedin/newsletter), validate, list, delete. Never auto-posts.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['draft_thread', 'validate', 'list', 'delete'] },
        id: { type: 'string' },
        title: { type: 'string' },
        platform: { type: 'string', enum: ['x', 'bluesky', 'mastodon', 'linkedin', 'newsletter'] },
        text: { type: 'string' },
        posts: { type: 'array', items: { type: 'string' } },
        save: { type: 'boolean' },
      },
    },
    run,
  }],
});
