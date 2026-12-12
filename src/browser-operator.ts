// 6.0.0 Phase E: Grounded Browser & Desktop Computer-Use Operator (`browser_operator`).
// Features:
//   1. Persistent authenticated Chromium profiles per workspace/space (`<dataDir>/browser-profiles/<name>`)
//   2. Set-of-Mark (SoM) numbered interactive element extraction for high-accuracy visual/DOM grounding
//   3. Hard Financial & Destructive Action Guardrail (auto-pauses for explicit owner approval before pay/checkout/delete/publish)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from './chat.ts';
import { findChromiumBinary } from './documents/studio-pdf.ts';
import { checkOutbound, netFetch, privateLocalOn } from './net-guard.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface SetOfMarkElement {
  mark: number;
  tag: 'button' | 'a' | 'input' | 'select' | 'textarea';
  label: string;
  href?: string;
  name?: string;
  type?: string;
  requiresApproval: boolean;
  guardReason?: string;
}

export interface BrowserActionGuard {
  allowedWithoutApproval: boolean;
  risk: 'safe' | 'financial' | 'destructive' | 'external-publish';
  reason?: string;
}

export interface BrowserInspectResult {
  url: string;
  profile: string;
  title: string;
  marks: SetOfMarkElement[];
  guardedCount: number;
}

const GUARD_RULES: readonly { risk: BrowserActionGuard['risk']; re: RegExp; reason: string }[] = [
  {
    risk: 'financial',
    re: /\b(pay\s*now|place\s*order|complete\s*purchase|confirm\s*payment|checkout|wire\s*transfer|send\s*money|transfer\s*funds|charge\s*card|subscribe\s*now|buy\s*now)\b/i,
    reason: 'Financial / payment submission requires explicit owner approval.',
  },
  {
    risk: 'destructive',
    re: /\b(delete\s*account|permanently\s*delete|destroy|drop\s*database|wipe\s*all|terminate\s*instance|revoke\s*all|close\s*account|cancel\s*plan)\b/i,
    reason: 'Destructive or irreversible action requires explicit owner approval.',
  },
  {
    risk: 'external-publish',
    re: /\b(publish\s*live|send\s*to\s*all|broadcast\s*email|submit\s*filing|send\s*invoice\s*to\s*client)\b/i,
    reason: 'External publish/broadcast requires explicit owner approval.',
  },
];

/** Hard guardrail classifying whether a browser click/submit target requires explicit owner confirmation. */
export function checkBrowserActionGuard(label: string, actionText = ''): BrowserActionGuard {
  const combined = `${label} ${actionText}`.trim();
  for (const r of GUARD_RULES) {
    if (r.re.test(combined)) {
      return { allowedWithoutApproval: false, risk: r.risk, reason: r.reason };
    }
  }
  return { allowedWithoutApproval: true, risk: 'safe' };
}

const slugOf = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'default';

export function browserProfilesRoot(app: AppContext): string {
  const dir = join(app.dataDir, 'browser-profiles');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function listBrowserProfiles(app: AppContext): { name: string; path: string }[] {
  const root = browserProfilesRoot(app);
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, path: join(root, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function ensureBrowserProfile(app: AppContext, profileName: string): { name: string; path: string } {
  const name = slugOf(profileName);
  const path = join(browserProfilesRoot(app), name);
  mkdirSync(path, { recursive: true });
  return { name, path };
}

export function deleteBrowserProfile(app: AppContext, profileName: string): boolean {
  const name = slugOf(profileName);
  const path = join(browserProfilesRoot(app), name);
  if (!existsSync(path)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

/** Extracts numbered Set-of-Mark interactive controls from HTML (buttons, links, inputs, selects, textareas). */
export function extractSetOfMarkElements(html: string): { title: string; marks: SetOfMarkElement[] } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const marks: SetOfMarkElement[] = [];

  const pushMark = (tag: SetOfMarkElement['tag'], label: string, extra: Partial<SetOfMarkElement> = {}) => {
    if (marks.length >= 60) return;
    const clean = label.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const guard = checkBrowserActionGuard(clean, `${extra.href ?? ''} ${extra.name ?? ''}`);
    marks.push({
      mark: marks.length + 1,
      tag,
      label: clean || `${tag}#${marks.length + 1}`,
      ...extra,
      requiresApproval: !guard.allowedWithoutApproval,
      ...(guard.reason ? { guardReason: guard.reason } : {}),
    });
  };

  let m: RegExpExecArray | null;
  const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  while ((m = btnRe.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const aria = /aria-label=["']([^"']+)["']/i.exec(attrs)?.[1] ?? '';
    pushMark('button', m[2] || aria);
  }

  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const href = /href=["']([^"']+)["']/i.exec(attrs)?.[1];
    const txt = (m[2] ?? '').replace(/<[^>]+>/g, ' ').trim();
    if (!txt && !href) continue;
    pushMark('a', txt || href || 'link', href ? { href: href.slice(0, 140) } : {});
  }

  const inpRe = /<(input|select|textarea)\b([^>]*)>/gi;
  while ((m = inpRe.exec(html)) !== null) {
    const tag = m[1]!.toLowerCase() as 'input' | 'select' | 'textarea';
    const attrs = m[2] ?? '';
    const type = /type=["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase();
    if (type === 'hidden') continue;
    const name = /name=["']([^"']+)["']/i.exec(attrs)?.[1];
    const placeholder = /placeholder=["']([^"']+)["']/i.exec(attrs)?.[1];
    const aria = /aria-label=["']([^"']+)["']/i.exec(attrs)?.[1];
    const value = /value=["']([^"']+)["']/i.exec(attrs)?.[1];
    pushMark(tag, aria || placeholder || value || name || tag, {
      ...(name ? { name } : {}),
      ...(type ? { type } : {}),
    });
  }

  return { title, marks };
}

/** Loads a URL using a persistent browser profile (headless Chromium if available, else fetch) and returns numbered SoM marks. */
export async function inspectPageWithProfile(
  app: AppContext,
  url: string,
  profileName = 'default',
): Promise<BrowserInspectResult> {
  const parsed = new URL(url.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolError('Only http:// and https:// URLs are supported.');
  }
  checkOutbound(parsed, 'browser inspection');
  const prof = ensureBrowserProfile(app, profileName);
  let html = '';
  // Chromium's subresource requests do not pass through the in-process guard.
  const bin = privateLocalOn() ? undefined : findChromiumBinary();
  if (bin) {
    try {
      html = execFileSync(
        bin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          `--user-data-dir=${prof.path}`,
          '--virtual-time-budget=2000',
          '--dump-dom',
          parsed.toString(),
        ],
        { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
      );
    } catch {
      html = '';
    }
  }
  if (!html) {
    const r = await netFetch(parsed, { signal: AbortSignal.timeout(8000), redirect: privateLocalOn() ? 'error' : 'follow' });
    html = await r.text();
  }
  const { title, marks } = extractSetOfMarkElements(html.slice(0, 200_000));
  return {
    url: parsed.toString(),
    profile: prof.name,
    title,
    marks,
    guardedCount: marks.filter((x) => x.requiresApproval).length,
  };
}

/** Agent tool for persistent-profile browser inspection, Set-of-Mark element grounding, and financial/destructive guard checks. */
export function createBrowserOperatorTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['create_profile', 'delete_profile'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'browser_operator',
      description:
        'Grounded Computer-Use Browser Operator with persistent authenticated profiles per workspace, numbered Set-of-Mark (SoM) interactive element extraction, and hard financial/destructive action guardrails. Actions: "profiles", "create_profile", "inspect_page", "check_guard", "delete_profile".',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['profiles', 'create_profile', 'inspect_page', 'check_guard', 'delete_profile'] },
          profile: { type: 'string', description: 'Persistent browser profile name (e.g. "vendor-portal").' },
          url: { type: 'string', description: 'Page URL to inspect (for inspect_page).' },
          label: { type: 'string', description: 'Button/action label to check against financial/destructive guardrails (for check_guard).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `browser_operator ${String(a.action ?? '')}${a.profile ? ` (${String(a.profile)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'profiles') {
        const list = listBrowserProfiles(app);
        return list.length ? list.map((p) => `- ${p.name} (${p.path})`).join('\n') : 'No persistent browser profiles created yet.';
      }
      if (action === 'create_profile') {
        const p = ensureBrowserProfile(app, String(args.profile ?? 'default'));
        return `Persistent browser profile "${p.name}" ready at ${p.path}.`;
      }
      if (action === 'delete_profile') {
        const ok = deleteBrowserProfile(app, String(args.profile ?? ''));
        return ok ? `Deleted browser profile "${args.profile}".` : `Profile "${args.profile}" not found.`;
      }
      if (action === 'check_guard') {
        const g = checkBrowserActionGuard(String(args.label ?? ''));
        return g.allowedWithoutApproval
          ? `Action "${args.label}" is SAFE to proceed.`
          : `GUARDRAIL BLOCKED [${g.risk.toUpperCase()}]: ${g.reason} Ask the owner for explicit confirmation first.`;
      }
      if (action === 'inspect_page') {
        const res = await inspectPageWithProfile(app, String(args.url ?? ''), String(args.profile ?? 'default'));
        const lines = res.marks.slice(0, 35).map((m) => `[${m.mark}] <${m.tag}> ${m.label}${m.requiresApproval ? ' [APPROVAL REQUIRED]' : ''}`);
        return `Inspected ${res.url} (profile="${res.profile}", title="${res.title}", ${res.marks.length} interactive marks, ${res.guardedCount} guarded):\n${lines.join('\n')}`;
      }
      throw new ToolError(`Unknown browser_operator action: ${action}`);
    },
  };
}
