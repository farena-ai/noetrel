// 8.1.0: Google Workspace AI Tools Addendum compliance (February 1, 2027 mandate).
//
// Starting February 1, 2027, external AI agents accessing Google Workspace (Gmail, Calendar, Drive,
// Docs, Sheets) must:
//   1. Route agent tool traffic through Google's official managed remote MCP servers
//      (https://gmailmcp.googleapis.com/mcp/v1, https://calendarmcp.googleapis.com/mcp/v1,
//      https://drivemcp.googleapis.com/mcp/v1 — or /mcp/v1self fallback) or the official `gwscli`,
//      rather than querying legacy REST APIs directly.
//   2. Use a dedicated OAuth 2.0 Web client marked "Use this client for an AI-powered agent" in
//      Google Cloud Console.
//   3. Enforce a hard <= 30-day retention cap on "Google Technical Information" (cached mail,
//      calendar, Drive metadata, inbox findings, derived memory indexes/embeddings), purge all
//      derived Google data immediately on disconnect/revocation, and never train/fine-tune models
//      on Workspace data.
//   4. Honor Human-in-the-Loop (HITL) form elicitation for sensitive writes (via src/mcp-elicit.ts).
//
// Dual-mode transition: brand-new setups default to `mode: 'mcp'`; existing legacy REST installs
// continue working seamlessly during transition with a one-click upgrade path before Feb 1, 2027.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { AppContext } from './chat.ts';
import { GOOGLE_CLIENT_VAULT } from './google.ts';
import type { McpServerConfig } from './tools/mcp.ts';
import type { Vault } from './vault.ts';

export const GOOGLE_WORKSPACE_DEADLINE = '2027-02-01';
export const GOOGLE_WORKSPACE_DEADLINE_MS = Date.parse('2027-02-01T00:00:00Z');
/** Hard ceiling mandated by the Google Workspace AI Tools Addendum for derived "Google Technical Information". */
export const GOOGLE_WORKSPACE_RETENTION_DAYS = 30;

export type GoogleWorkspaceService = 'gmail' | 'calendar' | 'drive';
export const GOOGLE_WORKSPACE_SERVICES: readonly GoogleWorkspaceService[] = ['gmail', 'calendar', 'drive'];

export interface GoogleWorkspaceSettings {
  /** 'mcp' = Official Google Workspace MCP servers (Feb 1, 2027 compliant); 'legacy' = Legacy REST API during transition. */
  mode?: 'mcp' | 'legacy';
  /** Owner confirmed their Google Cloud Web OAuth client has "Use this client for an AI-powered agent" enabled. */
  agentClientConfirmed?: boolean;
  /** Use /mcp/v1self (no interactive elicitation) instead of /mcp/v1 (full HITL elicitation; default false). */
  selfMode?: boolean;
  /** Which Workspace MCP servers to provision (default: all three). */
  services?: GoogleWorkspaceService[];
  /** Retention cap in days for derived Google Technical Information (clamped 1..30; default 30). */
  retentionDays?: number;
  /** ISO timestamp of the last retention sweep or manual/disconnect purge. */
  lastPurgedAt?: string;
}

export interface GoogleWorkspaceMcpSpec {
  id: 'google-gmail' | 'google-calendar' | 'google-drive';
  service: GoogleWorkspaceService;
  label: string;
  url: string;
  selfUrl: string;
  mcpApi: string;
  baseApi: string;
  scopes: readonly string[];
  summary: string;
}

export const GOOGLE_WORKSPACE_MCP_SERVERS: readonly GoogleWorkspaceMcpSpec[] = [
  {
    id: 'google-gmail',
    service: 'gmail',
    label: 'Google Gmail (Workspace MCP)',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    selfUrl: 'https://gmailmcp.googleapis.com/mcp/v1self',
    mcpApi: 'gmailmcp.googleapis.com',
    baseApi: 'gmail.googleapis.com',
    scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose', 'https://www.googleapis.com/auth/gmail.modify'],
    summary: 'Official Google-hosted Gmail MCP server for searching, reading, drafting, sending and organizing email with HITL approvals.',
  },
  {
    id: 'google-calendar',
    service: 'calendar',
    label: 'Google Calendar (Workspace MCP)',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    selfUrl: 'https://calendarmcp.googleapis.com/mcp/v1self',
    mcpApi: 'calendarmcp.googleapis.com',
    baseApi: 'calendar-json.googleapis.com',
    scopes: ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.freebusy'],
    summary: 'Official Google-hosted Calendar MCP server for listing calendars, checking availability and managing events with HITL approvals.',
  },
  {
    id: 'google-drive',
    service: 'drive',
    label: 'Google Drive (Workspace MCP)',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    selfUrl: 'https://drivemcp.googleapis.com/mcp/v1self',
    mcpApi: 'drivemcp.googleapis.com',
    baseApi: 'drive.googleapis.com',
    scopes: ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.readonly'],
    summary: 'Official Google-hosted Drive MCP server for searching, reading and creating Drive files within your permissions.',
  },
];

const SERVER_IDS = new Set<string>(GOOGLE_WORKSPACE_MCP_SERVERS.map((s) => s.id));
const HOST_RE = /^https:\/\/(?:gmail|calendar|drive|docs|sheets|slides|tasks|chat|people)mcp\.googleapis\.com\//i;

export function isGoogleWorkspaceMcpServer(name: string, url?: string): boolean {
  return SERVER_IDS.has(name) || Boolean(url && HOST_RE.test(url));
}

export function googleWorkspaceMcpUrl(spec: GoogleWorkspaceMcpSpec, selfMode = false): string {
  return selfMode ? spec.selfUrl : spec.url;
}

export function cleanGoogleWorkspaceSettings(raw: Partial<GoogleWorkspaceSettings> | undefined, hasLegacyConnected = false): Required<Omit<GoogleWorkspaceSettings, 'lastPurgedAt'>> & { lastPurgedAt?: string } {
  const mode: 'mcp' | 'legacy' = raw?.mode === 'legacy' ? 'legacy' : raw?.mode === 'mcp' ? 'mcp' : hasLegacyConnected ? 'legacy' : 'mcp';
  const services = Array.isArray(raw?.services)
    ? raw.services.filter((x): x is GoogleWorkspaceService => GOOGLE_WORKSPACE_SERVICES.includes(x as GoogleWorkspaceService))
    : [...GOOGLE_WORKSPACE_SERVICES];
  const retentionRaw = Number(raw?.retentionDays);
  const retentionDays = Number.isFinite(retentionRaw) ? Math.min(GOOGLE_WORKSPACE_RETENTION_DAYS, Math.max(1, Math.floor(retentionRaw))) : GOOGLE_WORKSPACE_RETENTION_DAYS;
  return {
    mode,
    agentClientConfirmed: raw?.agentClientConfirmed === true,
    selfMode: raw?.selfMode === true,
    services: services.length ? [...new Set(services)] : [...GOOGLE_WORKSPACE_SERVICES],
    retentionDays,
    ...(typeof raw?.lastPurgedAt === 'string' && raw.lastPurgedAt ? { lastPurgedAt: raw.lastPurgedAt } : {}),
  };
}

/** Reads the owner's saved Google OAuth Web client from the vault so Workspace MCP sign-in reuses it automatically. */
export function savedGoogleOAuthClient(vault: Vault): { clientId: string; clientSecret?: string } | undefined {
  const raw = vault.get(GOOGLE_CLIENT_VAULT);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { clientId?: unknown; clientSecret?: unknown };
    const clientId = typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '';
    const clientSecret = typeof parsed.clientSecret === 'string' ? parsed.clientSecret.trim() : '';
    return clientId ? { clientId, ...(clientSecret ? { clientSecret } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** Detects whether Google's official `gwscli` binary is installed on the host. */
export function detectGwsCli(): { installed: boolean; bin?: string } {
  const envBin = process.env.SARA_GWSCLI_BIN?.trim();
  if (envBin && existsSync(envBin)) return { installed: true, bin: envBin };
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = join(d, `gwscli${ext}`);
      if (existsSync(p)) return { installed: true, bin: p };
    }
  }
  return { installed: false };
}

/**
 * Provisions the selected official Google Workspace MCP servers (`google-gmail`, `google-calendar`,
 * `google-drive`) into `settings.mcpServers` without touching any other user MCP servers, and
 * switches `settings.googleWorkspace.mode` to `'mcp'`.
 */
export function provisionGoogleWorkspaceMcp(
  app: Pick<AppContext, 'settings'>,
  opts: { services?: GoogleWorkspaceService[]; selfMode?: boolean; agentClientConfirmed?: boolean; retentionDays?: number } = {},
): { provisioned: McpServerConfig[]; settings: ReturnType<typeof cleanGoogleWorkspaceSettings> } {
  const cur = app.settings.get();
  const nextGw = cleanGoogleWorkspaceSettings({
    ...cur.googleWorkspace,
    mode: 'mcp',
    ...(opts.services ? { services: opts.services } : {}),
    ...(typeof opts.selfMode === 'boolean' ? { selfMode: opts.selfMode } : {}),
    ...(typeof opts.agentClientConfirmed === 'boolean' ? { agentClientConfirmed: opts.agentClientConfirmed } : {}),
    ...(typeof opts.retentionDays === 'number' ? { retentionDays: opts.retentionDays } : {}),
  });
  const wanted = GOOGLE_WORKSPACE_MCP_SERVERS.filter((s) => nextGw.services.includes(s.service));
  const provisioned: McpServerConfig[] = wanted.map((spec) => ({
    name: spec.id,
    enabled: true,
    transport: 'http',
    url: googleWorkspaceMcpUrl(spec, nextGw.selfMode),
  }));
  const byId = new Map(provisioned.map((c) => [c.name, c]));
  const existing = cur.mcpServers ?? [];
  const merged: McpServerConfig[] = [];
  for (const s of existing) {
    if (byId.has(s.name)) {
      merged.push(byId.get(s.name)!);
      byId.delete(s.name);
    } else if (SERVER_IDS.has(s.name)) {
      // Unselected Google Workspace MCP server: disable rather than silently dropping user history.
      merged.push({ ...s, enabled: false });
    } else {
      merged.push(s);
    }
  }
  for (const fresh of byId.values()) merged.push(fresh);
  app.settings.update({
    mcpServers: merged,
    googleWorkspace: nextGw,
  });
  return { provisioned, settings: nextGw };
}

export interface GooglePurgeResult {
  mode: 'expired' | 'all';
  retentionDays: number;
  inboxItems: number;
  inboxCursors: number;
  gmailUndo: number;
  memories: number;
  total: number;
  purgedAt: string;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { name?: string } | undefined;
  return Boolean(row?.name);
}

/**
 * Enforces the Google Workspace AI Tools Addendum data-governance requirements:
 * - `mode: 'expired'`: hard <= 30-day retention cap on derived Google Technical Information
 *   (cached inbox findings, Gmail undo records, derived Google-provenance memory notes).
 * - `mode: 'all'`: immediate full purge when the owner disconnects or revokes Google access.
 */
export function purgeGoogleTechnicalInfo(
  db: DatabaseSync,
  opts: { mode: 'expired' | 'all'; retentionDays?: number; now?: Date; googleEmails?: readonly string[] },
): GooglePurgeResult {
  const now = opts.now ?? new Date();
  const retentionDays = Math.min(GOOGLE_WORKSPACE_RETENTION_DAYS, Math.max(1, Math.floor(opts.retentionDays ?? GOOGLE_WORKSPACE_RETENTION_DAYS)));
  const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const emails = (opts.googleEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  let inboxItems = 0;
  let inboxCursors = 0;
  let gmailUndo = 0;
  let memories = 0;

  // 1. Inbox helper derived findings (inbox_items & inbox_cursors)
  if (tableExists(db, 'inbox_items')) {
    const emailClause = emails.length ? ` OR lower(account) IN (${emails.map(() => '?').join(',')})` : '';
    const isGoogleAcct = `(account = 'google' OR account LIKE 'google:%' OR lower(account) LIKE '%@gmail.com' OR lower(account) LIKE '%@googlemail.com'${emailClause})`;
    if (opts.mode === 'all') {
      const r = db.prepare(`DELETE FROM inbox_items WHERE ${isGoogleAcct}`).run(...emails);
      inboxItems = Number(r.changes ?? 0);
    } else {
      const r = db.prepare(`DELETE FROM inbox_items WHERE ${isGoogleAcct} AND created_at < ?`).run(...emails, cutoffIso);
      inboxItems = Number(r.changes ?? 0);
    }
  }
  if (opts.mode === 'all' && tableExists(db, 'inbox_cursors')) {
    const emailClause = emails.length ? ` OR lower(account) IN (${emails.map(() => '?').join(',')})` : '';
    const isGoogleAcct = `(account = 'google' OR account LIKE 'google:%' OR lower(account) LIKE '%@gmail.com' OR lower(account) LIKE '%@googlemail.com'${emailClause})`;
    const r = db.prepare(`DELETE FROM inbox_cursors WHERE ${isGoogleAcct}`).run(...emails);
    inboxCursors = Number(r.changes ?? 0);
  }

  // 2. Gmail organize undo logs
  if (tableExists(db, 'gmail_undo')) {
    const r = opts.mode === 'all' ? db.prepare('DELETE FROM gmail_undo').run() : db.prepare('DELETE FROM gmail_undo WHERE created_at < ?').run(cutoffIso);
    gmailUndo = Number(r.changes ?? 0);
  }

  // 3. Derived memories tagged with Google Workspace provenance
  if (tableExists(db, 'memories')) {
    const cols = new Set((db.prepare('PRAGMA table_info(memories)').all() as { name: string }[]).map((c) => c.name));
    const hasOrigin = cols.has('origin');
    const derivedClause = hasOrigin ? "(origin = 'derived' OR origin IS NULL)" : '1=1';
    const googleEvidence = "(lower(coalesce(evidence, '')) LIKE '%[google-workspace]%' OR lower(coalesce(evidence, '')) LIKE '%gmail_search%' OR lower(coalesce(evidence, '')) LIKE '%gmail_read%' OR lower(coalesce(evidence, '')) LIKE '%google-gmail%' OR lower(coalesce(evidence, '')) LIKE '%google-calendar%' OR lower(coalesce(evidence, '')) LIKE '%google-drive%')";
    const ids = (opts.mode === 'all'
      ? db.prepare(`SELECT id FROM memories WHERE ${derivedClause} AND ${googleEvidence}`).all()
      : db.prepare(`SELECT id FROM memories WHERE ${derivedClause} AND ${googleEvidence} AND created_at < ?`).all(cutoffIso)) as { id: number }[];
    if (ids.length) {
      const delMem = db.prepare('DELETE FROM memories WHERE id = ?');
      const hasEmbeds = tableExists(db, 'memory_embeddings');
      const delEmb = hasEmbeds ? db.prepare('DELETE FROM memory_embeddings WHERE memory_id = ?') : undefined;
      for (const row of ids) {
        delMem.run(row.id);
        delEmb?.run(row.id);
      }
      memories = ids.length;
    }
  }

  const purgedAt = now.toISOString();
  return {
    mode: opts.mode,
    retentionDays,
    inboxItems,
    inboxCursors,
    gmailUndo,
    memories,
    total: inboxItems + inboxCursors + gmailUndo + memories,
    purgedAt,
  };
}

export interface GoogleWorkspaceComplianceView {
  mode: 'mcp' | 'legacy';
  deadline: string;
  daysUntilDeadline: number;
  pastDeadline: boolean;
  compliant: boolean;
  agentClientConfirmed: boolean;
  selfMode: boolean;
  services: GoogleWorkspaceService[];
  retentionDays: number;
  lastPurgedAt?: string;
  noModelTraining: true;
  hitlElicitation: boolean;
  gwsCli: { installed: boolean; bin?: string };
  servers: {
    id: string;
    service: GoogleWorkspaceService;
    label: string;
    url: string;
    mcpApi: string;
    configured: boolean;
    enabled: boolean;
    signedIn: boolean;
    needed: boolean;
  }[];
  nextSteps: string[];
}

export function googleWorkspaceComplianceStatus(
  app: Pick<AppContext, 'settings' | 'google' | 'mcp'>,
  now: Date = new Date(),
): GoogleWorkspaceComplianceView {
  const s = app.settings.get();
  const legacyConnected = Boolean(app.google?.status().connected);
  const gw = cleanGoogleWorkspaceSettings(s.googleWorkspace, legacyConnected);
  const mcpList = s.mcpServers ?? [];
  const oauth = app.mcp?.oauth;
  const servers = GOOGLE_WORKSPACE_MCP_SERVERS.map((spec) => {
    const cfg = mcpList.find((m) => m.name === spec.id);
    const url = cfg?.url ?? googleWorkspaceMcpUrl(spec, gw.selfMode);
    const st = oauth && cfg?.url ? oauth.status(spec.id, cfg.url) : { signedIn: false, ownClient: false };
    const needed = Boolean(app.mcp?.get(spec.id)?.signIn);
    return {
      id: spec.id,
      service: spec.service,
      label: spec.label,
      url,
      mcpApi: spec.mcpApi,
      configured: Boolean(cfg),
      enabled: Boolean(cfg?.enabled),
      signedIn: st.signedIn && !needed,
      needed,
    };
  });
  const selected = servers.filter((srv) => gw.services.includes(srv.service));
  const allSelectedConfigured = selected.length > 0 && selected.every((srv) => srv.configured && srv.enabled);
  const anySignedIn = selected.some((srv) => srv.signedIn);
  const diffMs = GOOGLE_WORKSPACE_DEADLINE_MS - now.getTime();
  const daysUntilDeadline = Math.max(0, Math.ceil(diffMs / 86_400_000));
  const pastDeadline = diffMs <= 0;
  const compliant = gw.mode === 'mcp' && gw.agentClientConfirmed && allSelectedConfigured && anySignedIn;

  const nextSteps: string[] = [];
  if (gw.mode !== 'mcp') nextSteps.push('Switch connection mode to Official Google Workspace MCP (required by February 1, 2027).');
  if (!gw.agentClientConfirmed) nextSteps.push('In Google Cloud Console, check "Use this client for an AI-powered agent" on your Web OAuth client and add the MCP callback URL.');
  if (!allSelectedConfigured) nextSteps.push('Press "Enable Google Workspace MCP" to provision the official Gmail, Calendar and Drive MCP servers.');
  if (allSelectedConfigured && !anySignedIn) nextSteps.push('Sign in to each enabled Google Workspace MCP server below.');

  return {
    mode: gw.mode,
    deadline: GOOGLE_WORKSPACE_DEADLINE,
    daysUntilDeadline,
    pastDeadline,
    compliant,
    agentClientConfirmed: gw.agentClientConfirmed,
    selfMode: gw.selfMode,
    services: gw.services,
    retentionDays: gw.retentionDays,
    ...(gw.lastPurgedAt ? { lastPurgedAt: gw.lastPurgedAt } : {}),
    noModelTraining: true,
    hitlElicitation: !gw.selfMode,
    gwsCli: detectGwsCli(),
    servers,
    nextSteps,
  };
}
