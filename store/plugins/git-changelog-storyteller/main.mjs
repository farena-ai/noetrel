import { plugin } from './sara-plugin.mjs';

const CONV_RE = /^(?:[0-9a-f]{7,40}\s+)?(feat|fix|perf|sec|security|docs|refactor|chore|test|build|ci)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;

async function run(args) {
  const version = String(args?.version ?? 'Unreleased').trim().slice(0, 32);
  const raw = Array.isArray(args?.commits)
    ? args.commits.map((x) => String(x).trim()).filter(Boolean)
    : String(args?.commits ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!raw.length) throw new Error('commits must be a non-empty list or newline-separated string.');

  const groups = { breaking: [], feat: [], fix: [], security: [], perf: [], other: [] };
  for (const line of raw.slice(0, 300)) {
    const m = CONV_RE.exec(line);
    if (m) {
      const type = m[1].toLowerCase();
      const scope = m[2] ? `**${m[2]}**: ` : '';
      const bang = Boolean(m[3]) || /BREAKING CHANGE/i.test(line);
      const item = `${scope}${m[4].trim()}`;
      if (bang) groups.breaking.push(item);
      if (type === 'feat') groups.feat.push(item);
      else if (type === 'fix') groups.fix.push(item);
      else if (type === 'sec' || type === 'security') groups.security.push(item);
      else if (type === 'perf') groups.perf.push(item);
      else groups.other.push(item);
    } else if (/BREAKING/i.test(line)) {
      groups.breaking.push(line);
    } else if (/\bfix(?:es|ed)?\b/i.test(line)) {
      groups.fix.push(line);
    } else {
      groups.other.push(line);
    }
  }

  const recommendedBump = groups.breaking.length ? 'major' : groups.feat.length ? 'minor' : 'patch';
  const sections = [`## [${version}]`, ''];
  const emit = (title, list) => { if (list.length) { sections.push(`### ${title}`, ...list.map((x) => `- ${x}`), ''); } };
  emit('Breaking Changes', groups.breaking);
  emit('Added', groups.feat);
  emit('Security', groups.security);
  emit('Performance', groups.perf);
  emit('Fixed', groups.fix);
  emit('Other Changes', groups.other);

  const markdown = sections.join('\n').trim();
  const launchSummary = `${version}: ${groups.feat.length} feature(s), ${groups.fix.length} fix(es)${groups.security.length ? `, ${groups.security.length} security update(s)` : ''}${groups.breaking.length ? `, ${groups.breaking.length} breaking change(s)` : ''}.`;
  return {
    content: JSON.stringify({ version, recommendedBump, counts: { breaking: groups.breaking.length, feat: groups.feat.length, fix: groups.fix.length, security: groups.security.length, perf: groups.perf.length, other: groups.other.length }, launchSummary, markdown }),
    card: { title: `Release Notes (${version})`, lines: [launchSummary, `Recommended SemVer bump: ${recommendedBump}`] },
  };
}

plugin({
  tools: [{
    name: 'changelog',
    description: 'Group raw or Conventional Commits into Keep-a-Changelog Markdown, breaking-change alerts and recommended SemVer bump.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['commits'],
      properties: {
        version: { type: 'string' },
        commits: {},
      },
    },
    run,
  }],
});
