/**
 * 7.17.0: One-Click "Why Did She Say That?" Turn Inspector.
 *
 * Adds a subtle owner-only "Why?" action button to assistant messages that carry a saved TurnTrace
 * (`m.meta.hasTrace === true`). Clicking lazily fetches `GET /api/messages/:id/trace` and toggles a
 * compact inline trace card inside the message without disturbing scroll position.
 */

function row(label, value) {
  const wrap = document.createElement('div');
  wrap.className = 'ti-row';
  const k = document.createElement('span');
  k.className = 'ti-k';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = 'ti-v';
  v.textContent = value;
  wrap.append(k, v);
  return wrap;
}

function renderTraceCard(trace, t) {
  const card = document.createElement('div');
  card.className = 'ti-card';
  if (!trace) {
    const empty = document.createElement('p');
    empty.className = 'muted small';
    empty.textContent = t('No turn trace recorded for this reply.');
    card.append(empty);
    return card;
  }

  const head = document.createElement('div');
  head.className = 'ti-head';
  const title = document.createElement('strong');
  title.textContent = t('Why she answered this way');
  const scope = document.createElement('span');
  scope.className = 'ti-badge';
  scope.textContent = trace.scope || 'owner';
  head.append(title, scope);
  card.append(head);

  const grid = document.createElement('div');
  grid.className = 'ti-grid';
  if (trace.model) grid.append(row(t('Model'), trace.model));

  const gateParts = [
    trace.adultOn ? t('Adult on') : t('Adult off'),
    trace.intimacy?.mode ? `${t('Exclusivity')}: ${trace.intimacy.mode}` : '',
    trace.intimacy?.tier ? `${t('Tier')}: ${trace.intimacy.tier}` : '',
    trace.intimacy?.declined ? t('Explicit declined') : '',
  ].filter(Boolean);
  if (gateParts.length) grid.append(row(t('Boundaries'), gateParts.join(' · ')));

  if (trace.relationship) {
    const r = trace.relationship;
    const stats = `${r.entity} (${r.interactions} ${r.interactions === 1 ? t('chat') : t('chats')}) · ${t('warmth')} ${Math.round(r.warmth * 100)}% · ${t('trust')} ${Math.round(r.trust * 100)}%${r.impression ? ` — ${r.impression}` : ''}`;
    grid.append(row(t('Relationship'), stats));
  }

  if (Array.isArray(trace.people) && trace.people.length) {
    grid.append(row(t('People'), trace.people.join(', ')));
  }

  if (Array.isArray(trace.mediaAndLinks) && trace.mediaAndLinks.length) {
    grid.append(row(t('Media & links'), trace.mediaAndLinks.join(' · ')));
  }

  if (trace.socialBroker) {
    const sb = trace.socialBroker;
    const parts = [sb.role];
    if (Array.isArray(sb.peers) && sb.peers.length) parts.push(`${t('after')} ${sb.peers.join(', ')}`);
    if (sb.reaction) parts.push(`${t('reaction')} ${sb.reaction}`);
    grid.append(row(t('Room coordination'), parts.join(' · ')));
  }

  if (trace.rhythm) {
    grid.append(row(t('Rhythm cues'), trace.rhythm));
  }

  if (trace.followUpScheduled) {
    grid.append(row(t('Follow-up'), trace.followUpScheduled));
  }

  card.append(grid);

  if (Array.isArray(trace.memories) && trace.memories.length) {
    const memWrap = document.createElement('div');
    memWrap.className = 'ti-mem';
    const mh = document.createElement('div');
    mh.className = 'ti-k';
    mh.textContent = t('Recalled memories');
    const ul = document.createElement('ul');
    for (const m of trace.memories.slice(0, 6)) {
      const li = document.createElement('li');
      li.textContent = m.preview || '';
      ul.append(li);
    }
    memWrap.append(mh, ul);
    card.append(memWrap);
  }

  return card;
}

export function turnInspectorButton(div, m, { api, t }) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost small ti-btn';
  btn.textContent = t('Why?');
  btn.title = t('Inspect why she answered this way');
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('click', async () => {
    const scroller = div.closest('#messages');
    const keepTop = scroller ? scroller.scrollTop : null;
    const existing = div.querySelector(':scope > .ti-card');
    if (existing) {
      existing.remove();
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('on');
      if (scroller && keepTop !== null) scroller.scrollTop = keepTop;
      return;
    }
    btn.disabled = true;
    try {
      let trace = div._turnTrace;
      if (trace === undefined) {
        const res = await api(`/messages/${encodeURIComponent(m.id)}/trace`);
        trace = res?.trace ?? null;
        div._turnTrace = trace;
      }
      div.append(renderTraceCard(trace, t));
      btn.setAttribute('aria-expanded', 'true');
      btn.classList.add('on');
      if (scroller && keepTop !== null) scroller.scrollTop = keepTop;
    } catch {
      /* ignore unavailable trace */
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}
