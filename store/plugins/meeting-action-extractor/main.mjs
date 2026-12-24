import { plugin } from './sara-plugin.mjs';

const KEY = 'meetings-v1';

function parseTranscript(raw) {
  const lines = String(raw ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const decisions = [];
  const actions = [];
  const questions = [];
  const speakers = new Set();
  for (const line of lines) {
    const sp = /^([A-Z][a-zA-Z0-9._ -]{1,28}):\s+(.+)$/.exec(line);
    const speaker = sp ? sp[1].trim() : '';
    const body = sp ? sp[2].trim() : line;
    if (speaker) speakers.add(speaker);
    if (/\b(?:decided|agreed|approved|confirmed|decision:|we will go with)\b/i.test(body)) {
      decisions.push({ text: body, ...(speaker ? { speaker } : {}) });
    }
    if (/^(?:action|todo|follow[- ]?up):/i.test(body) || /\b(?:will|needs to|has to|assigned to|is going to)\s+(?:send|build|fix|review|update|share|schedule|draft|ship|check)\b/i.test(body)) {
      const due = /\b(?:by|before|due)\s+([A-Z][a-z]+\s+\d{1,2}|\d{4}-\d{2}-\d{2}|Monday|Tuesday|Wednesday|Thursday|Friday|tomorrow|EOD|EOW)\b/i.exec(body)?.[1] ?? 'TBD';
      const owner = /@([a-zA-Z0-9._-]+)/.exec(body)?.[1] ?? speaker ?? 'TBD';
      actions.push({ task: body.replace(/^(?:action|todo|follow[- ]?up):\s*/i, ''), owner: owner || 'TBD', due, done: false });
    }
    if (body.endsWith('?') || /^question:/i.test(body)) {
      questions.push(body);
    }
  }
  return { speakers: [...speakers], decisions, actions, questions };
}

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && Array.isArray(raw.meetings) ? raw : { version: 1, meetings: [] };
}
async function save(sara, state) {
  if (state.meetings.length > 40) state.meetings = state.meetings.slice(-40);
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not save meetings ledger.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'extract') {
    const text = String(args.transcript ?? '').trim();
    if (!text || text.length > 40000) throw new Error('transcript must be 1-40,000 characters.');
    const title = String(args.title ?? 'Meeting').trim().slice(0, 120);
    const date = String(args.date ?? new Date().toISOString().slice(0, 10)).slice(0, 32);
    const parsed = parseTranscript(text);
    const id = `mtg_${Date.now().toString(36)}_${state.meetings.length + 1}`;
    const record = { id, title, date, ...parsed };
    if (args.save !== false) {
      state.meetings.push(record);
      await save(sara, state);
    }
    return {
      content: JSON.stringify(record),
      card: { title: `Meeting: ${title}`, lines: [`Decisions: ${parsed.decisions.length} · Actions: ${parsed.actions.length} · Open questions: ${parsed.questions.length}`] },
    };
  }
  if (op === 'open_actions') {
    const open = [];
    for (const m of state.meetings) {
      m.actions.forEach((a, idx) => {
        if (!a.done) open.push({ meetingId: m.id, meetingTitle: m.title, index: idx, ...a });
      });
    }
    return { content: JSON.stringify({ openCount: open.length, open }), card: { title: 'Open Meeting Actions', lines: [`${open.length} open action item(s) across ${state.meetings.length} meeting(s)`] } };
  }
  if (op === 'complete_action') {
    const m = state.meetings.find((x) => x.id === String(args.meetingId ?? ''));
    const idx = Number(args.index);
    if (!m || !Number.isInteger(idx) || !m.actions[idx]) throw new Error('Unknown meetingId or action index.');
    m.actions[idx].done = true;
    await save(sara, state);
    return { content: JSON.stringify({ status: 'completed', meetingId: m.id, index: idx, task: m.actions[idx].task }) };
  }
  if (op === 'followup_draft') {
    const m = state.meetings.find((x) => x.id === String(args.meetingId ?? '')) ?? state.meetings.at(-1);
    if (!m) throw new Error('No saved meeting found.');
    const body = [
      `Subject: Recap & Next Steps — ${m.title} (${m.date})`,
      '',
      'Hi everyone,',
      '',
      'Here is a quick recap of our discussion:',
      '',
      'Decisions:',
      ...(m.decisions.length ? m.decisions.map((d) => `- ${d.text}`) : ['- (none recorded)']),
      '',
      'Action items:',
      ...(m.actions.length ? m.actions.map((a) => `- [${a.done ? 'x' : ' '}] ${a.task} (Owner: ${a.owner}, Due: ${a.due})`) : ['- (none recorded)']),
      '',
      ...(m.questions.length ? ['Open questions:', ...m.questions.map((q) => `- ${q}`), ''] : []),
      'Please reply if anything needs adjustment.',
    ].join('\n');
    return { content: JSON.stringify({ status: 'draft-only-not-sent', meetingId: m.id, draft: body }), card: { title: 'Follow-up Draft (Not Sent)', lines: [`Prepared recap for "${m.title}" (${m.actions.length} actions)`] } };
  }
  if (op === 'list') {
    return { content: JSON.stringify({ meetings: state.meetings.map(({ id, title, date, decisions, actions }) => ({ id, title, date, decisions: decisions.length, actions: actions.length })) }) };
  }
  throw new Error('operation must be extract, open_actions, complete_action, followup_draft or list.');
}

plugin({
  tools: [{
    name: 'actions',
    description: 'Extract decisions, owners, due dates and follow-up drafts from meeting transcripts: extract, open_actions, complete_action, followup_draft, list.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['extract', 'open_actions', 'complete_action', 'followup_draft', 'list'] },
        title: { type: 'string' },
        date: { type: 'string' },
        transcript: { type: 'string' },
        save: { type: 'boolean' },
        meetingId: { type: 'string' },
        index: { type: 'integer' },
      },
    },
    run,
  }],
});
