// T62 + Agent Isolation Redesign:
// 1. Classifies every Settings page as agent-owned ('agent'), inheriting-with-override ('inherit'),
//    or shared across the server ('server'), so the user always sees what scope they are editing.
// 2. On inheriting pages, shows whether a secondary companion follows Main or has her own overrides,
//    with one button to follow Main again (DELETE /api/companions/current/own?keys=…, owner only).

/** The settings each inheriting page edits (src/companions.ts INHERIT_KEYS). */
export const OWN_PAGES = {
  'models-default': ['defaultProviderId', 'defaultModel', 'modelAutoSwitch', 'thinking', 'lookFirst', 'historyBudgetMode', 'historyBudgetChars', 'lean', 'nextAsk', 'claimJudge'],
  'models-routes': ['routes', 'autoJobs', 'defaultFallbacks', 'fallbackAfterSec'],
  'ab-tools': ['toolPermissions', 'mcpPolicy', 'lean'],
  'ab-precise': ['precise', 'contradict'],
  'pj-safety': ['sandboxGate', 'securityPass', 'threatModel', 'redteam'],
  'dh-usage': ['turnBudgets', 'longRuns', 'spend', 'tokenSaver'],
  'ab-budgets': ['turnBudgets', 'longRuns', 'spend', 'tokenSaver'],
  'ab-projects': ['coAuthor'],
};

/** Settings pages whose controls belong strictly to the active companion (COMPANION_KEYS / per-agent DB). */
export const AGENT_OWNED_PAGES = new Set([
  'her-character',
  'her-relationship',
  'her-work',
  'her-workflows',
  'her-look',
  'her-pictures',
  'her-voice',
  'her-calls',
  'you-appearance',
  'you-briefing',
  'you-leave-by',
  'ab-when',
  'you-day',
  'you-tickers',
  'you-details',
  'you-upkeep',
  'you-knows',
  'you-adult',
  'you-automations',
  'co-discord',
  'co-telegram',
  'co-pickup',
  'co-continuity',
  'ab-skills',
  'ab-plugins',
  'ab-library',
]);

/** Returns 'agent', 'inherit', or 'server' for any Settings page id. Pure, for tests and UI. */
export function pageScope(pageId) {
  if (AGENT_OWNED_PAGES.has(pageId)) return 'agent';
  if (Object.prototype.hasOwnProperty.call(OWN_PAGES, pageId)) return 'inherit';
  return 'server';
}

/** True when a secondary companion has at least one custom override on `pageId`. */
export function hasOwnOverride(pageId, ownKeys = []) {
  const keys = OWN_PAGES[pageId];
  if (!keys || !Array.isArray(ownKeys) || !ownKeys.length) return false;
  return keys.some((k) => ownKeys.includes(k));
}

/**
 * Paints the line on `page` (nothing for the main companion). `reload` reads the page again after
 * her own choices are cleared.
 */
export async function paintOwnChoices(page, { api, t, reload, onChanged } = {}) {
  const keys = OWN_PAGES[page];
  const line = document.querySelector(`.settings-page[data-page="${page}"] [data-own-choices]`);
  const d = await api('/companions/current/own').catch(() => null);
  if (!keys || !line) return d;
  if (!d || d.main) {
    line.hidden = true;
    return d;
  }
  const mine = keys.filter((k) => d.own.includes(k));
  const words = document.createElement('span');
  words.textContent = mine.length ? t('These choices are for {name} only.', { name: d.name }) : t("{name} uses your main companion's choices here.", { name: d.name });
  const parts = [words];
  if (mine.length && d.owner) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost small';
    b.textContent = t("Use {main}'s choices", { main: d.mainName });
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api(`/companions/current/own?keys=${mine.join(',')}`, { method: 'DELETE' });
        await reload?.();
        const updated = await paintOwnChoices(page, { api, t, reload, onChanged });
        onChanged?.(updated);
      } catch (err) {
        b.disabled = false;
        words.textContent = err.message;
      }
    });
    parts.push(document.createTextNode(' '), b);
  }
  line.replaceChildren(...parts);
  line.hidden = false;
  return d;
}

/**
 * Paints the universal scope banner in the Settings page header (#settings-scope-bar).
 * Shows Only {Name}, {Name} (custom / follows Main) + Reset, or All agents (Server-wide),
 * plus a Strict isolation pill when NOETREL_STRICT_AGENTS=1.
 */
export function paintScopeBar(bar, page, opts = {}) {
  if (!bar) return;
  if (!page || page === 'home' || page === 'co-services') {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  const { t = (s) => s, name = '', mainName = '', isMain = true, own = [], strict = false, owner = true, onReset } = opts;
  const scope = pageScope(page);
  const pill = document.createElement('span');
  pill.className = `s3-scope-pill s3-scope-${scope}`;
  const parts = [pill];

  if (scope === 'agent') {
    pill.textContent = name ? t('Only {name}', { name }) : t('This companion only');
  } else if (scope === 'inherit') {
    const keys = OWN_PAGES[page] ?? [];
    const mine = keys.filter((k) => own.includes(k));
    if (isMain) {
      pill.textContent = name ? t('{name} (default for new agents)', { name }) : t('Default for new agents');
    } else if (mine.length) {
      pill.textContent = t('Custom for {name}', { name });
      if (owner && typeof onReset === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost small s3-scope-reset';
        btn.textContent = t("Use {main}'s choices", { main: mainName });
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          await onReset(mine);
        });
        parts.push(btn);
      }
    } else {
      pill.textContent = t("{name} follows {main}'s defaults", { name, main: mainName });
    }
  } else {
    pill.textContent = t('All agents (Server-wide)');
  }

  if (strict) {
    const lock = document.createElement('span');
    lock.className = 's3-scope-pill s3-scope-strict';
    lock.textContent = t('Strict isolation active');
    parts.push(lock);
  }

  bar.replaceChildren(...parts);
  bar.hidden = false;
}
