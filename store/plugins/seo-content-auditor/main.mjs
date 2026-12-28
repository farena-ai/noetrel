import { plugin } from './sara-plugin.mjs';

async function run(args) {
  const html = String(args?.content ?? '');
  if (!html.trim() || html.length > 150_000) throw new Error('content must be 1-150000 characters.');
  const issues = [];
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  if (!title) issues.push({ severity: 'high', rule: 'missing-title', message: 'Missing <title> tag.' });
  else if (title.length < 25 || title.length > 65) issues.push({ severity: 'medium', rule: 'title-length', message: `Title length is ${title.length} chars (target 30-60).` });

  const metaDesc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ?? '';
  if (!metaDesc) issues.push({ severity: 'high', rule: 'missing-meta-description', message: 'Missing meta description.' });
  else if (metaDesc.length < 70 || metaDesc.length > 165) issues.push({ severity: 'medium', rule: 'meta-length', message: `Meta description is ${metaDesc.length} chars (target 110-160).` });

  const hasOg = /property=["']og:title["']/i.test(html);
  const hasCanonical = /rel=["']canonical["']/i.test(html);
  const hasJsonLd = /application\/ld\+json/i.test(html);
  if (!hasOg) issues.push({ severity: 'low', rule: 'missing-og', message: 'Missing OpenGraph og:title tag.' });
  if (!hasCanonical) issues.push({ severity: 'low', rule: 'missing-canonical', message: 'Missing rel="canonical" link.' });

  const h1s = [...html.matchAll(/<h1\b/gi)].length;
  if (h1s === 0) issues.push({ severity: 'high', rule: 'missing-h1', message: 'Page has no <h1> heading.' });
  if (h1s > 1) issues.push({ severity: 'medium', rule: 'multiple-h1', message: `Page has ${h1s} <h1> headings (prefer 1).` });

  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)];
  const missingAlt = imgs.filter((m) => !/\balt=["'][^"']+["']/i.test(m[0])).length;
  if (missingAlt) issues.push({ severity: 'medium', rule: 'missing-alt', message: `${missingAlt} image(s) missing descriptive alt text.` });

  const plain = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').trim();
  const words = plain ? plain.split(' ').length : 0;
  const sentences = Math.max(1, (plain.match(/[.!?]+/g) ?? []).length);
  const avgWordsPerSentence = Number((words / sentences).toFixed(1));

  const score = Math.max(0, 100 - issues.reduce((s, x) => s + (x.severity === 'high' ? 20 : x.severity === 'medium' ? 10 : 5), 0));
  return {
    content: JSON.stringify({ score, title, metaDescLength: metaDesc.length, h1Count: h1s, imageCount: imgs.length, missingAlt, hasOg, hasCanonical, hasJsonLd, words, avgWordsPerSentence, issues }),
    card: { title: 'SEO & Content Audit', lines: [`Score: ${score}/100 · ${issues.length} issue(s) · ${words} words`, `OG: ${hasOg ? 'yes' : 'no'} · Canonical: ${hasCanonical ? 'yes' : 'no'} · JSON-LD: ${hasJsonLd ? 'yes' : 'no'}`] },
  };
}

plugin({
  tools: [{
    name: 'seo',
    description: 'Audit supplied HTML/Markdown for title/meta lengths, OpenGraph, canonical, JSON-LD, H1 count, missing alt text and readability.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: {
        content: { type: 'string' },
      },
    },
    run,
  }],
});
