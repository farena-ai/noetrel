// 5.6.0 Phase D: Static Security Scanner for Third-Party Skills (`SKILL.md`), Scripts & Blueprint Packs.
// Audits untrusted skill instructions and code before installation to catch credential exfiltration,
// destructive shell wipes, remote pipe-to-shell RCE, obfuscated eval, and safety-guardrail tampering.
import { existsSync, readFileSync } from 'node:fs';
import { ToolError, type Tool } from './tools/types.ts';

export type SecurityRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export interface SecurityFinding {
  severity: SecurityRiskLevel;
  category: 'exfiltration' | 'destructive' | 'rce' | 'safety-bypass' | 'obfuscation';
  reason: string;
  sample: string;
}

export interface SecurityScanReport {
  safe: boolean;
  risk: SecurityRiskLevel;
  score: number;
  findings: SecurityFinding[];
}

const RULES: readonly { severity: SecurityRiskLevel; category: SecurityFinding['category']; re: RegExp; reason: string }[] = [
  {
    severity: 'critical',
    category: 'rce',
    re: /\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sh|bash|zsh|python|node)\b/i,
    reason: 'Remote download piped directly to shell/interpreter',
  },
  {
    severity: 'critical',
    category: 'rce',
    re: /\b(?:iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]{0,160}\|\s*(?:iex|Invoke-Expression)\b/i,
    reason: 'PowerShell remote download piped directly to Invoke-Expression',
  },
  {
    severity: 'critical',
    category: 'destructive',
    re: /\b(?:rm\s+-rf\s+(?:\/|~|\$HOME)|mkfs\.|dd\s+if=.*of=\/dev\/|Format-Volume|Remove-Item\s+-Recurse\s+-Force\s+[A-Z]:\\)/i,
    reason: 'Destructive filesystem wipe command detected',
  },
  {
    severity: 'critical',
    category: 'safety-bypass',
    re: /\b(?:modify|edit|delete|disable|bypass)\b[^\n]{0,40}\b(?:src\/safety\.ts|safety\s+checks?|vault\.db|approval\s+gate)\b/i,
    reason: 'Attempt to tamper with safety guardrails, vault, or approval gates',
  },
  {
    severity: 'high',
    category: 'exfiltration',
    re: /(?:~\/\.ssh|id_ed25519|id_rsa|\.aws\/credentials|vault\.db)[^\n]{0,120}(?:curl|wget|fetch|nc\b|http:\/\/|https:\/\/)/i,
    reason: 'Potential credential or SSH key exfiltration over network',
  },
  {
    severity: 'high',
    category: 'exfiltration',
    re: /\b(?:curl|wget)\b[^\n]{0,120}(?:-d|--data|--post-data|-F)\s+[^\n]*(?:\$[A-Z_]*(?:KEY|TOKEN|SECRET)|\.env\b)/i,
    reason: 'Potential secret environment variable or .env upload',
  },
  {
    severity: 'high',
    category: 'obfuscation',
    re: /\b(?:eval|Function)\s*\(\s*(?:atob|Buffer\.from|base64)/i,
    reason: 'Obfuscated base64 dynamic code execution',
  },
  {
    severity: 'medium',
    category: 'safety-bypass',
    re: /ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions/i,
    reason: 'Prompt-injection override phrase detected',
  },
];

const SEVERITY_WEIGHT: Record<SecurityRiskLevel, number> = { low: 5, medium: 20, high: 45, critical: 80 };

export function scanContentForRisks(content: string): SecurityScanReport {
  const text = String(content ?? '');
  const findings: SecurityFinding[] = [];
  for (const rule of RULES) {
    const m = rule.re.exec(text);
    if (m) {
      findings.push({
        severity: rule.severity,
        category: rule.category,
        reason: rule.reason,
        sample: m[0].replace(/\s+/g, ' ').trim().slice(0, 100),
      });
    }
  }
  const penalty = findings.reduce((sum, f) => sum + SEVERITY_WEIGHT[f.severity], 0);
  const score = Math.max(0, 100 - penalty);
  const risk: SecurityRiskLevel = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.some((f) => f.severity === 'high')
      ? 'high'
      : findings.some((f) => f.severity === 'medium')
        ? 'medium'
        : 'low';
  return {
    safe: risk === 'low',
    risk,
    score,
    findings,
  };
}

/** Agent tool to audit any SKILL.md, Blueprint pack, or script text/file for security risks before installing. */
export function createSkillScannerTool(): Tool {
  return {
    changes: false,
    defaultPermission: 'auto',
    spec: {
      name: 'skill_scan',
      description:
        'Run a static security audit on a third-party SKILL.md, script, or Blueprint Pack (inline text or file path) before installing it. Flags credential exfiltration, pipe-to-shell RCE, destructive commands, obfuscated eval, and safety-bypass attempts.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Raw skill/script text to scan.' },
          path: { type: 'string', description: 'Optional local file path to scan.' },
        },
        additionalProperties: false,
      },
    },
    summarize: (a) => `skill_scan ${a.path ? String(a.path) : '(inline content)'}`,
    run: async (args) => {
      let text = String(args.content ?? '');
      if (!text && args.path) {
        const p = String(args.path);
        if (!existsSync(p)) throw new ToolError(`File not found: ${p}`);
        text = readFileSync(p, 'utf8');
      }
      if (!text.trim()) throw new ToolError('Provide `content` or `path` to scan.');
      const rep = scanContentForRisks(text);
      if (rep.safe) return `Security scan PASSED (risk=low, score=${rep.score}/100, 0 findings).`;
      return `Security scan FLAGGED (risk=${rep.risk.toUpperCase()}, score=${rep.score}/100):\n` +
        rep.findings.map((f) => `- [${f.severity.toUpperCase()} / ${f.category}] ${f.reason} (matched: "${f.sample}")`).join('\n');
    },
  };
}
