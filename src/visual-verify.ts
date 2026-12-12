// 4.6.0 / 5.4.0: Autonomous Full-Stack Live Browser QA Loop.
// Safely inspects a local dev server URL (loopback only — strict SSRF guard),
// checks HTTP status, page title, rendered Chromium DOM (detecting blank SPA roots and JS overlays),
// captures desktop + mobile screenshots, and optionally runs Vision layout QA.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContext } from './chat.ts';
import { resolveProvider } from './chat.ts';
import { findChromiumBinary } from './documents/studio-pdf.ts';
import { netFetch, privateLocalOn } from './net-guard.ts';
import { seesPictures } from './providers/types.ts';
import { recordVerificationCatch } from './self-improve.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface VisualVerifyReport {
  ok: boolean;
  url: string;
  status: number | null;
  title: string;
  errors: string[];
  checkedAt: string;
  summary: string;
  renderedTextLen?: number;
  desktopScreenshotBytes?: number;
  mobileScreenshotBytes?: number;
  visionScore?: number;
  visionIssues?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const ERROR_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'Unhandled runtime error', re: /unhandled\s+runtime\s+error/i },
  { label: 'React hydration mismatch', re: /hydration\s+failed|text\s+content\s+does\s+not\s+match/i },
  { label: 'Server error overlay', re: /internal\s+server\s+error|cannot\s+get\s+\/|vite\s+error/i },
  { label: 'Reference/Type error', re: /\b(?:ReferenceError|TypeError|SyntaxError):/ },
];

export function validateLocalVerifyUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// local URLs are allowed.' };
    }
    if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
      return { ok: false, error: 'Visual verification only inspects local dev servers (localhost / 127.0.0.1).' };
    }
    return { ok: true, url: u };
  } catch {
    return { ok: false, error: 'Invalid URL.' };
  }
}

export function analyzeHtmlForErrors(html: string): { title: string; errors: string[] } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const errors: string[] = [];
  for (const { label, re } of ERROR_PATTERNS) {
    if (re.test(text)) errors.push(label);
  }
  return { title, errors };
}

export async function runLocalVisualVerify(rawUrl: string, timeoutMs = 8000): Promise<VisualVerifyReport> {
  const checkedAt = new Date().toISOString();
  const v = validateLocalVerifyUrl(rawUrl);
  if (!v.ok) {
    return { ok: false, url: rawUrl, status: null, title: '', errors: [v.error], checkedAt, summary: v.error };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await netFetch(v.url, { signal: ac.signal, redirect: 'error' });
    const body = await r.text();
    const { title, errors } = analyzeHtmlForErrors(body.slice(0, 120_000));
    if (!r.ok) errors.unshift(`HTTP ${r.status}`);
    const ok = r.ok && errors.length === 0;
    const summary = ok
      ? `Verified ${v.url.toString()} (HTTP ${r.status}${title ? ` — ${title}` : ''}, 0 error markers).`
      : `Verification found ${errors.length} issue(s) on ${v.url.toString()}: ${errors.join('; ')}.`;
    return { ok, url: v.url.toString(), status: r.status, title, errors, checkedAt, summary };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, url: v.url.toString(), status: null, title: '', errors: [msg], checkedAt, summary: `Could not reach ${v.url.toString()}: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 5.4.0: Full-Stack Live Browser QA Loop.
 * 1. HTTP status + raw error check (strict loopback-only SSRF guard)
 * 2. Headless Chromium --dump-dom rendered check (catches blank SPA roots & client-side crash overlays)
 * 3. Desktop (1280x800) & Mobile (390x844) screenshot capture
 * 4. Optional Vision QA audit when an AppContext with a vision model is passed.
 */
export async function runFullStackBrowserQa(
  rawUrl: string,
  opts: { app?: AppContext; signal?: AbortSignal; captureScreenshots?: boolean; timeoutMs?: number } = {},
): Promise<VisualVerifyReport> {
  const base = await runLocalVisualVerify(rawUrl, opts.timeoutMs ?? 8000);
  if (!base.status) return base;
  if (privateLocalOn()) return { ...base, summary: base.summary + ' HTTP only. Private local mode disables browser rendering and vision checks.' };

  const errors = [...base.errors];
  let renderedTextLen: number | undefined;
  let desktopShot: Buffer | undefined;
  let mobileShot: Buffer | undefined;
  let visionScore: number | undefined;
  let visionIssues: string | undefined;

  const bin = findChromiumBinary();
  if (bin) {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-qa-'));
    try {
      const dom = execFileSync(
        bin,
        ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--virtual-time-budget=2500', '--dump-dom', base.url],
        { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const analyzed = analyzeHtmlForErrors(dom.slice(0, 180_000));
      for (const e of analyzed.errors) {
        if (!errors.includes(e)) errors.push(`Rendered DOM: ${e}`);
      }
      const visibleText = dom
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      renderedTextLen = visibleText.length;
      if (renderedTextLen < 12) {
        errors.push('Rendered page appears blank (less than 12 visible characters after JS execution).');
      }

      if (opts.captureScreenshots !== false) {
        const dPath = join(dir, 'desktop.png');
        const mPath = join(dir, 'mobile.png');
        try {
          execFileSync(
            bin,
            ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=1280,800', `--screenshot=${dPath}`, base.url],
            { timeout: 12_000, windowsHide: true, stdio: 'ignore' },
          );
          if (existsSync(dPath)) desktopShot = readFileSync(dPath);
        } catch {
          /* best effort */
        }
        try {
          execFileSync(
            bin,
            ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=390,844', `--screenshot=${mPath}`, base.url],
            { timeout: 12_000, windowsHide: true, stdio: 'ignore' },
          );
          if (existsSync(mPath)) mobileShot = readFileSync(mPath);
        } catch {
          /* best effort */
        }
      }
    } catch {
      /* Chromium render best-effort */
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  if (opts.app && desktopShot && desktopShot.length > 500 && process.env.NOETREL_SKIP_VISION_CRITIQUE !== '1' && !opts.signal?.aborted) {
    try {
      const st = opts.app.settings.get();
      const route = st.routes?.vision ?? (st.defaultProviderId ? { providerId: st.defaultProviderId, model: st.defaultModel } : undefined);
      if (route?.providerId) {
        const resolved = resolveProvider(opts.app, route.providerId, route.model ?? null, { purpose: 'browser-qa-vision' });
        if (seesPictures(resolved.provider.config)) {
          const images = [{ mime: 'image/png', data: desktopShot.toString('base64') }];
          if (mobileShot && mobileShot.length > 500) images.push({ mime: 'image/png', data: mobileShot.toString('base64') });
          let raw = '';
          const stream = resolved.provider.stream({
            model: resolved.model,
            maxTokens: 180,
            temperature: 0,
            reasoning: 'none',
            signal: opts.signal ? AbortSignal.any([AbortSignal.timeout(20_000), opts.signal]) : AbortSignal.timeout(20_000),
            messages: [
              {
                role: 'system',
                content: 'You are a strict web UI QA reviewer. Inspect desktop (and mobile if attached) screenshots of a local dev server. Reply JSON ONLY: {"score":1-10,"ok":true|false,"issues":"concrete layout/overflow/blank/broken bugs or none"}.',
              },
              { role: 'user', content: `Audit rendered web app at ${base.url}.`, images },
            ],
          });
          for await (const ev of stream) if (ev.type === 'text') raw += ev.text;
          const m = raw.match(/\{[\s\S]*\}/);
          if (m) {
            const p = JSON.parse(m[0]) as { score?: number; ok?: boolean; issues?: string };
            visionScore = Math.max(1, Math.min(10, Number(p.score) || 8));
            if (p.ok === false || visionScore < 7) {
              visionIssues = String(p.issues || 'visual layout defects detected').slice(0, 220);
              errors.push(`Vision QA (${visionScore}/10): ${visionIssues}`);
              recordVerificationCatch(opts.app, { domain: 'coding', tool: 'visual_qa', issue: visionIssues });
            }
          }
        }
      }
    } catch {
      /* best effort */
    }
  }

  const ok = base.status >= 200 && base.status < 400 && errors.length === 0;
  const summary = ok
    ? `Full-Stack Browser QA PASSED for ${base.url} (HTTP ${base.status}${renderedTextLen !== undefined ? `, ${renderedTextLen} visible chars` : ''}${visionScore !== undefined ? `, Vision ${visionScore}/10` : ''}, 0 errors).`
    : `Full-Stack Browser QA FAILED for ${base.url}: ${errors.join('; ')}.`;

  return {
    ...base,
    ok,
    errors,
    summary,
    ...(renderedTextLen !== undefined ? { renderedTextLen } : {}),
    ...(desktopShot ? { desktopScreenshotBytes: desktopShot.length } : {}),
    ...(mobileShot ? { mobileScreenshotBytes: mobileShot.length } : {}),
    ...(visionScore !== undefined ? { visionScore } : {}),
    ...(visionIssues ? { visionIssues } : {}),
  };
}

/** Agent tool for verifying a live local web app/UI end-to-end (HTTP + Chromium DOM + Desktop/Mobile Vision QA). */
export function createVisualQaTool(getApp: () => AppContext): Tool {
  return {
    changes: false,
    defaultPermission: 'auto',
    spec: {
      name: 'visual_qa',
      description:
        'Run a Full-Stack Live Browser QA check on a local dev server URL (localhost / 127.0.0.1 only). Verifies HTTP status, executes JS in headless Chromium to detect blank SPA roots or runtime overlays, captures desktop + mobile screenshots, and runs Vision layout QA.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Local URL to verify, e.g. "http://127.0.0.1:3000".' },
          captureScreenshots: { type: 'boolean', description: 'Capture desktop & mobile screenshots for Vision QA (default true).' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `visual_qa ${String(a.url ?? '')}`,
    run: async (args, ctx) => {
      const url = String(args.url ?? '').trim();
      if (!url) throw new ToolError('Provide a localhost / 127.0.0.1 URL to verify.');
      const rep = await runFullStackBrowserQa(url, {
        app: getApp(),
        signal: ctx.signal,
        captureScreenshots: args.captureScreenshots !== false,
      });
      return rep.summary;
    },
  };
}
