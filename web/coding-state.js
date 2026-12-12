// Ignore obsolete responses even if navigation returns to the original workspace.
export function watchWorkspace(current, read, paint) {
  let selected, generation = 0, pending;
  async function refresh(force = false) {
    const ws = current();
    if (ws !== selected) {
      selected = ws;
      generation++;
      pending = null;
      paint(ws, null);
    }
    if (!ws) return;
    if (pending && !force) return pending;
    const sequence = ++generation;
    pending = read(ws).then(
      value => { if (generation === sequence && current() === ws) paint(ws, value); },
      error => { if (generation === sequence && current() === ws) paint(ws, null, error); },
    ).finally(() => { if (generation === sequence) pending = null; });
    return pending;
  }
  return { refresh };
}

export function scoped(path, id) {
  return id ? path + (path.includes('?') ? '&' : '?') + 'conversationId=' + encodeURIComponent(id) : path;
}

export function trackGit(current, conversation, paint) {
  const scope = () => current() ? current() + '/' + (conversation() || '') : '';
  const watcher = watchWorkspace(scope, async key => {
    const [ws, id] = key.split('/');
    const response = await fetch(scoped('/api/workspaces/' + encodeURIComponent(ws) + '/git', id));
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    if (data.workspace === ws) return data.git;
    throw new Error('Unexpected workspace');
  }, (key, git, error) => paint(key.split('/')[0], git, error));
  const visible = () => { if (!document.hidden) void watcher.refresh(); };
  window.addEventListener('focus', visible);
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('noetrel:edited', () => void watcher.refresh(true));
  setInterval(visible, 90_000);
  return watcher;
}

export function diagnostic(output) {
  const match = /(?:^|[\s(])(?:\.\/)?([\w.-]+(?:\/[\w.-]+)*):([1-9]\d{0,7})(?::\d+)?\b/m.exec(output);
  if (!match || match[1].split('/').includes('..')) return null;
  return { path: match[1], line: Number(match[2]) };
}

// The tool call itself may succeed while its command exits nonzero. Only the
// leading receipt is trusted here, never a quoted status from inside the log.
export function shellOutcome(output) {
  const head = /^\[(?:exit code (none|-?\d+)|timed out(?: after \d+(?:\.\d+)?s)?)(?=, |\])/.exec(output);
  return { code: head?.[1] ?? null, failed: Boolean(head && head[1] !== '0') };
}
