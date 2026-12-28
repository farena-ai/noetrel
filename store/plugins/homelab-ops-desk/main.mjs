import { plugin } from './sara-plugin.mjs';

function auditConfig(kind, content) {
  const findings = [];
  const ports = new Map();
  const lines = content.split(/\r?\n/);

  lines.forEach((raw, idx) => {
    const line = raw.trim();
    const ln = idx + 1;
    if (!line || line.startsWith('#')) return;

    if (kind === 'compose' || kind === 'auto') {
      const pm = /^-\s*["']?(?:(0\.0\.0\.0|127\.0\.0\.1|\[::\]):)?(\d{2,5}):(\d{2,5})/.exec(line);
      if (pm) {
        const host = pm[1] || '0.0.0.0';
        const hp = pm[2];
        if (ports.has(hp)) findings.push({ severity: 'high', line: ln, rule: 'port-conflict', message: `Host port ${hp} is bound more than once (first at line ${ports.get(hp)}).` });
        else ports.set(hp, ln);
        if (host === '0.0.0.0' && !['80', '443'].includes(hp)) {
          findings.push({ severity: 'medium', line: ln, rule: 'public-bind', message: `Port ${hp} binds 0.0.0.0; bind 127.0.0.1:${hp}:${pm[3]} if fronted by a reverse proxy.` });
        }
      }
      if (/^privileged:\s*true/i.test(line)) findings.push({ severity: 'high', line: ln, rule: 'privileged-container', message: 'Container runs privileged: true; scope capabilities instead where possible.' });
      if (/image:\s*\S+:latest\b/i.test(line)) findings.push({ severity: 'low', line: ln, rule: 'unpinned-latest', message: 'Unpinned :latest image tag can drift unexpectedly on recreate.' });
    }
    if (kind === 'systemd' || kind === 'auto') {
      if (/^User=root$/i.test(line)) findings.push({ severity: 'medium', line: ln, rule: 'systemd-root', message: 'Service runs as root; prefer a dedicated unprivileged user when feasible.' });
    }
    if (kind === 'proxy' || kind === 'auto') {
      if (/proxy_pass\s+http:\/\//i.test(line) && !/upgrade/i.test(content)) {
        findings.push({ severity: 'low', line: ln, rule: 'ws-upgrade-missing', message: 'Reverse proxy config has no WebSocket Upgrade header directive.' });
      }
    }
  });

  if ((kind === 'compose' || (kind === 'auto' && /^services:/m.test(content))) && !/restart:/i.test(content)) {
    findings.push({ severity: 'medium', line: 1, rule: 'missing-restart', message: 'No restart policy found (add restart: unless-stopped for unattended reboot recovery).' });
  }
  if ((kind === 'systemd' || (kind === 'auto' && /\[Service\]/i.test(content))) && !/^Restart=/m.test(content)) {
    findings.push({ severity: 'medium', line: 1, rule: 'systemd-no-restart', message: 'Systemd [Service] section is missing Restart=on-failure or Restart=always.' });
  }

  const score = Math.max(0, 100 - findings.reduce((s, f) => s + (f.severity === 'high' ? 25 : f.severity === 'medium' ? 12 : 5), 0));
  return { kind, score, portsBound: [...ports.keys()], findings };
}

async function run(args) {
  const content = String(args?.content ?? '');
  if (!content.trim() || content.length > 80_000) throw new Error('content must be 1-80000 characters.');
  const kind = ['auto', 'compose', 'systemd', 'proxy'].includes(args?.kind) ? args.kind : 'auto';
  const res = auditConfig(kind, content);
  return {
    content: JSON.stringify(res),
    card: { title: 'Homelab Ops Audit', lines: [`Readiness score: ${res.score}/100 · ${res.findings.length} finding(s)`, ...(res.portsBound.length ? [`Host ports: ${res.portsBound.join(', ')}`] : [])] },
  };
}

plugin({
  tools: [{
    name: 'homelab',
    description: 'Audit Docker Compose, systemd unit or reverse-proxy configs for port conflicts, exposure and restart/DR gaps.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: {
        kind: { type: 'string', enum: ['auto', 'compose', 'systemd', 'proxy'] },
        content: { type: 'string' },
      },
    },
    run,
  }],
});
