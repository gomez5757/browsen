/// <reference lib="es2023.intl" />

interface Status {
  connected: boolean;
  panicked?: boolean;
  shortcuts: Record<string, string>;
  runningCount?: number;
  recording?: { tabId: number; origin: string; count: number } | null;
  currentTab?: { id: number; own?: boolean; shared: boolean; shareable: boolean; origin?: string };
  sharedTabs?: { tabId?: number; id?: number; title?: string; url?: string; origin?: string }[];
  spaces?: { key?: string; space: string; count: number }[];
}

const tr = (key: string, fallback: string, values?: string[]) =>
  globalThis.chrome?.i18n?.getMessage?.(key, values) ||
  fallback.replace(/\$(\d+)/g, (placeholder, index: string) => values?.[Number(index) - 1] ?? placeholder);
const language = tr('languageTag', 'en');
document.documentElement.lang = language;
document.documentElement.dir = /^(ar|he)$/.test(language) ? 'rtl' : 'ltr';
// The space of an agent that gave no name comes as "agente" from Browsen, whatever the language.
const spaceLabel = (space: string) => space.replace(/^agente(?=$| \d+$)/, tr('defaultSpace', 'agent'));
const numbers = new Intl.NumberFormat(language);
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const closeModal = get<HTMLDialogElement>('close-space');
const confirmClose = get<HTMLButtonElement>('confirm-close-space');
const closeFeedback = get('close-space-feedback');
const feedback = get('feedback');
// The answer goes right under what was touched: at the end of the menu it was out of sight.
function say(text: string, touched: HTMLElement): void {
  touched.after(feedback);
  feedback.textContent = text;
}
const permissionSelect = get<HTMLSelectElement>('permission-level');
const permissionOptions = [
  ['read_only', 'Solo leer'], ['ask_all', 'Preguntar todo'],
  ['ask_sensitive', 'Preguntar lo delicado'], ['no_ask', 'Sin preguntar'],
];
get('permission-label').textContent = tr('permissionLabel', 'Permisos');
for (const [level, label] of permissionOptions) {
  const option = document.createElement('option');
  option.value = level ?? '';
  option.textContent = tr('permissionLevel_' + level, label ?? '');
  permissionSelect.append(option);
}
const sitePermissions = get('site-permissions');
function applyPermission(permissionLevel?: unknown, update = true): void {
  if (update) {
    permissionSelect.value = typeof permissionLevel === 'string' &&
      permissionOptions.some(([level]) => level === permissionLevel) ? permissionLevel : 'ask_sensitive';
  }
  get('permission-selection').textContent = permissionSelect.selectedOptions?.[0]?.textContent ?? '';
  const warning = get('permission-warning');
  warning.hidden = permissionSelect.value !== 'no_ask';
  warning.textContent = warning.hidden ? '' : tr('permissionNoAskWarning', 'Warning. The agent can act without asking you.');
  get('permission-help').hidden = !warning.hidden;
  get('permission-help').textContent = permissionSelect.value === 'read_only' ? tr('permissionHelpRead', 'Reads the tabs you share. Opens and changes nothing.')
    : permissionSelect.value === 'ask_all' ? tr('permissionHelpAll', 'Asks before every change on a page.')
    : tr('permissionHelp', 'Asks before sending, paying, deleting or publishing.');
  // A granted site is not asked about at any level, so the words above would not be true on their own.
  if (permissionSelect.value !== 'read_only' && !sitePermissions.hidden) get('permission-help').textContent += ' ' + tr('permissionHelpSites', "Doesn't ask on sites with permission.");
}
async function showPermission(): Promise<void> {
  const { permissionLevel } = await chrome.storage.local.get('permissionLevel');
  applyPermission(permissionLevel);
}
if (chrome.tabGroups && chrome.storage?.local) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.permissionLevel) void showPermission().catch(() => undefined);
  });
  permissionSelect.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    permissionSelect.disabled = true;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:permission', level: permissionSelect.value })) throw new Error();
    } catch {
      say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), get('permissions'));
    } finally {
      await showPermission().catch(() => undefined);
      permissionSelect.disabled = false;
      permissionSelect.focus();
    }
  });
}
const viewerAccessSelect = get<HTMLSelectElement>('viewer-access-level');
const viewerAccessOptions = [
  ['off', 'Apagado'],
  ['agent', 'Solo pestañas del agente'],
  ['all', 'Todas las pestañas'],
];
get('settings-label').textContent = tr('moreSettings', 'Más ajustes');
get('viewer-access-label').textContent = tr('viewerAccessLabel', 'Visor en Orca');
for (const [value, label] of viewerAccessOptions) {
  const option = document.createElement('option');
  option.value = value ?? '';
  option.textContent = tr('viewerAccess_' + value, label ?? '');
  viewerAccessSelect.append(option);
}
function applyViewerAccess(viewerAccess?: unknown, update = true): void {
  if (update) {
    viewerAccessSelect.value = typeof viewerAccess === 'string' &&
      viewerAccessOptions.some(([value]) => value === viewerAccess) ? viewerAccess : 'agent';
  }
  get('viewer-selection').textContent = viewerAccessSelect.selectedOptions?.[0]?.textContent ?? '';
  // Another app can use the person's own tabs: that never hides behind a fold.
  if (viewerAccessSelect.value === 'all') get<HTMLDetailsElement>('settings').open = true;
  get('viewer-help').hidden = viewerAccessSelect.value === 'off';
  get('viewer-help').textContent = viewerAccessSelect.value === 'all' ? tr('viewerHelpAll', "Lets you watch and use all your tabs from another app, not only the agent's.")
    : tr('viewerHelp', "Lets you watch and use the agent's tabs from another app.");
}
async function showViewerAccess(): Promise<void> {
  const { viewerAccess } = await chrome.storage.local.get('viewerAccess');
  applyViewerAccess(viewerAccess);
}
if (chrome.tabGroups && chrome.storage?.local) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.viewerAccess) void showViewerAccess().catch(() => undefined);
  });
  viewerAccessSelect.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    viewerAccessSelect.disabled = true;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:viewer-access', access: viewerAccessSelect.value })) throw new Error();
    } catch {
      say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), get('viewer-access'));
    } finally {
      await showViewerAccess().catch(() => undefined);
      viewerAccessSelect.disabled = false;
      viewerAccessSelect.focus();
    }
  });
}
type SitePermission = { host: string; expiresAt: number | null };
const siteList = get('site-permissions-list');
get('site-permissions-heading').textContent = tr('permissionSites', 'Sitios con permiso');
const siteExpiryFormat = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
let siteListVersion = 0;
async function showSitePermissions(): Promise<void> {
  const version = ++siteListVersion;
  const grants = await chrome.runtime.sendMessage({ type: 'browsen:site-permissions' }) as SitePermission[] | false;
  if (version !== siteListVersion || !Array.isArray(grants)) return;
  const rows = grants.map(({ host, expiresAt }) => {
    const row = document.createElement('li');
    const info = document.createElement('span');
    info.textContent = host + ' · ' + (expiresAt === null ? tr('permissionSiteNoExpiry', 'Sin caducidad') : tr('permissionSiteUntil', 'hasta $1', [siteExpiryFormat.format(expiresAt)]));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = tr('permissionSiteRemove', 'Quitar');
    remove.setAttribute('aria-label', remove.textContent + ' · ' + host);
    remove.addEventListener('click', async event => {
      if (!event.isTrusted) return;
      remove.disabled = true;
      try {
        if (!await chrome.runtime.sendMessage({ type: 'browsen:site-permission-remove', host })) throw new Error();
        await showSitePermissions();
      } catch {
        say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), siteList);
      } finally {
        remove.disabled = false;
      }
    });
    row.append(info, remove);
    return row;
  });
  siteList.replaceChildren(...rows);
  sitePermissions.hidden = !rows.length;
  applyPermission(undefined, false);
}
void showSitePermissions().catch(() => undefined);

// Permission prompts also wait here: Windows can hide the notification (Do not disturb).
const approvals = get('approvals');
const approvalList = get('approvals-list');
get('approvals-heading').textContent = tr('permissionPending', 'Permisos pendientes');
// The second click of a double click lands on whatever took the place of the first button: "Stop now" became "Resume" and
// undid the stop, and "Allow" approved the next request too. Found by the tester on 2026-12-24.
const lastClick = { at: -Infinity, x: 0, y: 0 };
document.addEventListener('click', event => {
  if (!event.isTrusted || !event.detail || !(event.target as Element).closest('button')) return;
  const { clientX: x, clientY: y } = event, at = performance.now();
  const repeated = at - lastClick.at < 500 && Math.hypot(x - lastClick.x, y - lastClick.y) < 8;
  Object.assign(lastClick, { at, x, y });
  if (repeated) { event.preventDefault(); event.stopImmediatePropagation(); }
}, true);

let approvalVersion = 0;
let approvalsLoaded = false;
// Rows stay in place across refreshes, and a new or shifted button ignores clicks aimed at what was there before.
const GUARD_MS = 500, MOVED_GUARD_MS = 1100;
const heldUntil = new WeakMap<HTMLButtonElement, number>();
const held = (button: HTMLButtonElement) => performance.now() < (heldUntil.get(button) ?? 0);
// It looks off meanwhile. "disabled" would also take the keyboard focus away.
function hold(button: HTMLButtonElement, ms: number): void {
  const until = performance.now() + ms;
  if (until <= (heldUntil.get(button) ?? 0)) return;
  heldUntil.set(button, until);
  button.setAttribute('aria-disabled', 'true');
  setTimeout(() => { if (heldUntil.get(button) === until) button.setAttribute('aria-disabled', 'false'); }, ms);
}
// A request for the person arrives after the status, and changes what it says.
let paintStatus = (): void => undefined;
const approvalRows = new Map<string, { row: HTMLElement; text: string; buttons: HTMLButtonElement[]; who: HTMLElement }>();
// Two agents can ask for the same thing in the same words. With one alone, its name would only be noise.
function nameAgents(): void {
  const names = new Set([...approvalRows.values()].flatMap(({ who }) => who.textContent || []));
  for (const { who } of approvalRows.values()) who.hidden = !who.textContent || names.size < 2 && spaceRows.size < 2;
}
async function agentOf(tabId: number): Promise<string> {
  const { groupId } = await chrome.tabs.get(tabId);
  const { title } = await chrome.tabGroups.get(groupId);
  return title?.startsWith('Browsen · ') ? spaceLabel(title.slice(10)) : title?.startsWith('B·') ? spaceLabel(title.slice(2)) : '';
}
async function showApprovals(): Promise<void> {
  const version = ++approvalVersion;
  const pending = await chrome.runtime.sendMessage({ type: 'browsen:approvals' }) as { id: string; text: string; origin: string; tabId?: number; tab?: number; allow24h?: boolean }[] | false;
  if (version !== approvalVersion || !Array.isArray(pending)) return;
  const ids = new Set(pending.map(({ id }) => id));
  let moved = false;
  for (const [id, { row }] of approvalRows) {
    if (ids.has(id)) continue;
    row.remove();
    approvalRows.delete(id);
    moved = true;
  }
  // The rest shift under the pointer: those below a removed one, and with the menu scrolled to its end also those above.
  if (moved) for (const { buttons } of approvalRows.values()) for (const button of buttons) hold(button, MOVED_GUARD_MS);
  const added = pending.filter(({ id }) => !approvalRows.has(id));
  if (moved || (approvalsLoaded && added.length)) hold(shareButton, MOVED_GUARD_MS);
  // A handover also waits here: with its notification closed, nothing else said which tab needs the user.
  const baseHeading = pending.length && pending.every(({ tabId }) => tabId !== undefined)
    ? tr('handoverTitle', 'Browsen necesita tu ayuda') : tr('permissionPending', 'Permisos pendientes');
  get('approvals-heading').textContent = pending.length > 1 ? `${baseHeading} (${numbers.format(pending.length)})` : baseHeading;
  for (const { id, text, origin, tabId, tab = tabId, allow24h } of added) {
    const row = document.createElement('li');
    const info = document.createElement('span');
    info.id = 'approval-' + id;
    // The question already names the site.
    const site = origin?.replace(/^https?:\/\//, ''), said = ` ${tr('handoverAgentSays', 'Agente')}: `;
    info.textContent = (tabId === undefined ? text : text.replace(said, '\n' + said.trim() + ' ')) + (site && !text.includes(site) ? (tabId === undefined ? ' · ' : '\n') + site : '');
    const who = document.createElement('bdi');
    who.className = 'who';
    who.hidden = true;
    const question = info.textContent;
    info.append(who);
    if (tab !== undefined) void agentOf(tab).then(name => { who.textContent = name; nameAgents(); }).catch(() => undefined);
    const buttons: HTMLButtonElement[] = (['done', 'cancelled'] as const).map(answer => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = answer;
      button.textContent = answer === 'cancelled' ? tr('permissionCancel', 'Cancelar')
        : tabId === undefined ? tr('permissionAllow', 'Permitir') : tr('handoverDone', 'Listo');
      button.setAttribute('aria-describedby', info.id);
      button.addEventListener('click', async event => {
        if (!event.isTrusted || held(button)) return;
        for (const other of buttons) other.disabled = true;
        try {
          if (!await chrome.runtime.sendMessage({ type: 'browsen:approval-answer', id, answer })) throw new Error();
        } catch {
          say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), approvals);
          for (const other of buttons) other.disabled = false;
        }
        await showApprovals();
      });
      return button;
    });
    if (allow24h) {
      const btn24h = document.createElement('button');
      btn24h.type = 'button';
      btn24h.className = 'allow-24h';
      btn24h.textContent = tr('permissionAllow24h', 'Permitir 24 h (incl. pagos)');
      btn24h.setAttribute('aria-describedby', info.id);
      btn24h.addEventListener('click', async event => {
        if (!event.isTrusted || held(btn24h)) return;
        for (const other of buttons) other.disabled = true;
        try {
          if (!await chrome.runtime.sendMessage({ type: 'browsen:approval-answer', id, answer: 'done', scope: '24h' })) throw new Error();
        } catch {
          say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), approvals);
          for (const other of buttons) other.disabled = false;
        }
        await showApprovals();
      });
      buttons.splice(1, 0, btn24h);
    }
    if (approvalsLoaded) for (const button of buttons) hold(button, GUARD_MS);
    row.append(info, ...buttons);
    if (tab !== undefined) {
      const go = document.createElement('button');
      go.type = 'button';
      go.textContent = tr('goToTab', 'Ir a la pestaña');
      go.addEventListener('click', async () => {
        const shown = await chrome.tabs.update(tab, { active: true }).catch(() => undefined);
        if (shown) await chrome.windows.update(shown.windowId, { focused: true }).catch(() => undefined);
        else say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), approvals);
      });
      if (tabId !== undefined) info.after(go);
      else row.append(go);
    }
    approvalRows.set(id, { row, text: question, buttons, who });
    approvalList.append(row);
  }
  approvals.hidden = !approvalRows.size;
  approvalsLoaded = true;
  nameAgents();
  if (added.length) get('approvals-status').textContent = added.map(({ id }) => approvalRows.get(id)!.text).join(' ');
  else if (moved) get('approvals-status').textContent = '';
  paintStatus();
}
void showApprovals().catch(() => undefined);
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(key => key.startsWith('permissionSite:'))) {
    void showSitePermissions().catch(() => undefined);
  }
});
// Agents pick this browser profile with BROWSEN_PROFILE set to the same name.
const profileInput = get<HTMLInputElement>('profile-name');
if (/^[a-p]{32}$/.test(chrome.runtime.id)) {
  const pairing = document.createElement('details');
  const title = document.createElement('summary');
  title.textContent = tr('pairTitle', 'Pair this profile with Browsen');
  const help = document.createElement('p');
  help.textContent = tr('pairHelp', 'Paste the code shown by browsen setup in the terminal. You only need this once.');
  const challenge = document.createElement('input');
  challenge.placeholder = tr('pairChallenge', 'Code from browsen setup');
  challenge.setAttribute('aria-label', challenge.placeholder);
  challenge.autocomplete = 'off';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.textContent = tr('pairConfirm', 'Confirm and show local code');
  const result = document.createElement('output');
  const next = document.createElement('p'), command = document.createElement('code'), copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = tr('copy', 'Copiar');
  copy.hidden = true;
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(command.textContent);
    copy.textContent = tr('copied', 'Copiado.');
    setTimeout(() => { copy.textContent = tr('copy', 'Copiar'); }, 2000);
    void chrome.storage?.session?.remove('pairing').catch(() => undefined);
  });
  const session = chrome.storage?.session;
  challenge.addEventListener('input', () => { result.textContent = next.textContent = command.textContent = ''; copy.hidden = true; void session?.remove('pairing').catch(() => undefined); });
  const pair = async (keep = true) => {
    const token = challenge.value.trim();
    if (!/^[a-f0-9]{32}$/.test(token)) {
      result.textContent = tr('pairInvalid', 'That code is not valid. Copy the whole code shown in the terminal.');
      result.scrollIntoView({ block: 'nearest' });
      return;
    }
    const bytes = new TextEncoder().encode(token + ':' + chrome.runtime.id);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (challenge.value.trim() === token) {
      const code = Array.from(hash.slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
      result.textContent = '';
      next.textContent = tr('pairNext', 'Go back to the terminal and repeat the browsen setup command, adding: --resume --code').replace(/\s*--resume --code\s*/, ' ').trim();
      command.textContent = `--resume --code ${code}`;
      copy.hidden = false;
      // It came out below the edge of the menu, as if Enter had done nothing.
      // Reopened, the menu is still growing.
      setTimeout(() => copy.scrollIntoView({ block: 'nearest' }), keep ? 0 : 200);
      // Going to the terminal closes this menu, and the code went with it.
      if (keep) void session?.set({ pairing: { token, at: Date.now() } }).catch(() => undefined);
    }
  };
  confirm.addEventListener('click', () => void pair());
  pairing.addEventListener('toggle', () => {
    if (!pairing.open || challenge.value) return;
    confirm.scrollIntoView({ block: 'nearest' });
    challenge.focus({ preventScroll: true });
  });
  challenge.addEventListener('keydown', event => { if (event.key === 'Enter') void pair(); });
  // Only while the terminal is waiting: afterwards the menu opened here every time, with a code already used.
  void session?.get('pairing').then(({ pairing }) => pairing as { token?: unknown; at?: number } | undefined).then(kept => {
    const token = kept?.token;
    if (typeof token !== 'string' || Date.now() - (kept?.at ?? 0) > 5 * 60_000) return;
    challenge.value = token;
    get<HTMLDetailsElement>('settings').open = pairing.open = true;
    void pair(false);
  }).catch(() => undefined);
  pairing.append(title, help, challenge, confirm, result, next, command, copy);
  get('profile').after(pairing);
}
get('profile-label').textContent = tr('profileLabel', 'Nombre de este perfil');
profileInput.placeholder = tr('profilePlaceholder', 'p. ej. Trabajo');
if (chrome.storage?.local) {
  let savedName = '', saving: ReturnType<typeof setTimeout> | undefined;
  void chrome.storage.local.get(['permissionLevel', 'viewerAccess', 'profileName']).then(({ permissionLevel, viewerAccess, profileName }) => {
    if (chrome.tabGroups) {
      applyPermission(permissionLevel);
      get('permissions').hidden = false;
      applyViewerAccess(viewerAccess);
      get('viewer-access').hidden = false;
    }
    savedName = profileInput.value = typeof profileName === 'string' ? profileName : '';
    get('profile').hidden = false;
  }).catch(() => undefined);
  const saveProfile = async () => {
    clearTimeout(saving);
    if (profileInput.value === savedName) return;
    savedName = profileInput.value;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:profile', name: profileInput.value })) throw new Error();
      say(profileInput.value.trim() ? tr('profileSaved', 'Perfil guardado.') : tr('profileCleared', 'Nombre borrado.'), get('profile'));
    } catch {
      say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), get('profile'));
    }
  };
  // Found by the tester on 2026-12-24: a click outside or Escape closes the menu before "change", and the name was lost.
  profileInput.addEventListener('input', event => {
    if (!event.isTrusted) return;
    clearTimeout(saving);
    saving = setTimeout(() => void saveProfile(), 50);
  });
  profileInput.addEventListener('change', event => { if (event.isTrusted) void saveProfile(); });
  globalThis.addEventListener?.('pagehide', () => { if (saving) void saveProfile(); });
}
const spaceRows = new Map<string, { row: HTMLLIElement; countLabel: HTMLSpanElement; count: number; space: string }>();
let closingSpace: string | undefined;
let closePending = false;
let version = 0;

for (const id of ['panic', 'panic-label']) get(id).textContent = tr('cmdPanicStop', 'Stop now');
get('set-shortcut').textContent = tr('setShortcut', 'Set a shortcut');
get('set-shortcut').addEventListener('click', () => { void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); });
get('resume').textContent = tr('resume', 'Resume Browsen');
get('spaces-heading').textContent = tr('spacesHeading', 'Agent spaces');
get('shared-tabs-heading').textContent = tr('sharedTabsHeading', 'Pestañas que compartes');
const unshareAllButton = get<HTMLButtonElement>('unshare-all');
unshareAllButton.textContent = tr('unshareAllTabs', 'Dejar de compartir todas');
unshareAllButton.addEventListener('click', async event => {
  if (!event.isTrusted) return;
  unshareAllButton.disabled = true;
  try {
    const result = await requestChange('browsen:unshare-all', {});
    await refresh();
    if (result !== 'ok') say(changeError(result), get('shared-tabs'));
  } finally {
    unshareAllButton.disabled = false;
  }
});
const openLog = get<HTMLButtonElement>('open-log');
openLog.textContent = tr('logOpen', 'Ver registro');
openLog.hidden = false;
openLog.onclick = () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('log/log.html') }).catch(() => {
    say(tr('logUnavailable', 'No se pudo abrir el registro.'), openLog);
  });
};
const closeTabsLabel = tr('closeSpaceTabs', 'Close the tabs in this space');
get('close-space-title').textContent = closeTabsLabel;
confirmClose.textContent = tr('closeSpace', 'Close');
get('cancel-close-space').textContent = tr('handoverCancel', 'Cancel');

let lastRunningCount = 0;
let activeRecording: Status['recording'] = null;
const recordingSection = get('recording');
const recordingText = get('recording-text');
const recordingGo = get<HTMLButtonElement>('recording-go');
const recordingStop = get<HTMLButtonElement>('recording-stop');
recordingGo.textContent = tr('goToTab', 'Ir a la pestaña');
recordingStop.textContent = tr('recordingStop', 'Detener');
recordingGo.addEventListener('click', async () => {
  const tabId = activeRecording?.tabId;
  if (tabId === undefined) return;
  const shown = await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  if (shown) await chrome.windows.update(shown.windowId, { focused: true }).catch(() => undefined);
  else say(tr('changeUnconfirmed', 'No se pudo confirmar el cambio.'), recordingSection);
});
recordingStop.addEventListener('click', async event => {
  if (!event.isTrusted) return;
  const tabId = activeRecording?.tabId;
  if (tabId === undefined) return;
  recordingStop.disabled = true;
  try {
    const result = await requestChange('browsen:stop-recording', { tabId });
    await refresh();
    if (result !== 'ok') say(changeError(result), recordingSection);
  } finally {
    recordingStop.disabled = false;
  }
});

function showRecording(recording: Status['recording']): void {
  activeRecording = recording ?? null;
  recordingSection.hidden = !activeRecording;
  if (!activeRecording) return;
  const domain = activeRecording.origin.replace(/^https?:\/\//, '');
  const steps = activeRecording.count === 1
    ? tr('recordingStepOne', '1 paso')
    : tr('recordingStepsMany', '$1 pasos', [numbers.format(activeRecording.count)]);
  recordingText.textContent = tr('recordingActive', 'Grabando receta en $1 · $2', [domain, steps]);
}

function updateActivityLine(): void {
  const activity = get('activity');
  const running = lastRunningCount > 0 && !(approvalRows.size > 0 && lastRunningCount <= approvalRows.size);
  activity.hidden = !running;
  activity.textContent = running ? `${tr('runningActions', 'Running actions')}: ${numbers.format(lastRunningCount)}` : '';
}

function showSharedTabs(state: Status): void {
  const section = get('shared-tabs');
  const list = get('shared-tabs-list');
  const tabs = state.sharedTabs ?? [];
  section.hidden = !tabs.length;
  unshareAllButton.hidden = tabs.length < 2;
  if (!tabs.length) {
    list.replaceChildren();
    return;
  }
  const rows = tabs.map(tab => {
    const tabId = tab.tabId ?? tab.id;
    const row = document.createElement('li');
    const info = document.createElement('span');
    const rawHost = tab.origin ?? (tab.url ? (() => { try { return new URL(tab.url).host; } catch { return tab.url; } })() : '');
    const host = rawHost.replace(/^https?:\/\//, '');
    info.textContent = tab.title && host && !tab.title.includes(host) ? `${tab.title} · ${host}` : tab.title || host || String(tabId ?? '');
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.textContent = tr('unshareTabShort', 'Dejar de compartir');
    stop.setAttribute('aria-label', `${stop.textContent} · ${info.textContent}`);
    stop.addEventListener('click', async event => {
      if (!event.isTrusted || tabId === undefined) return;
      stop.disabled = true;
      try {
        const result = await requestChange('browsen:unshare-tab', { tabId });
        await refresh();
        if (result !== 'ok') say(changeError(result), section);
      } finally {
        stop.disabled = false;
      }
    });
    row.append(info, stop);
    return row;
  });
  list.replaceChildren(...rows);
}

function showActivity(state: Status): void {
  lastRunningCount = state.runningCount ?? 0;
  updateActivityLine();
  showSharedTabs(state);

  const spacesSection = get('spaces');
  const spacesList = get('spaces-list');
  spacesSection.hidden = !state.spaces?.length;
  const spaces = state.spaces ?? [];
  const keys = new Set(spaces.map(item => item.key ?? item.space));
  for (const [rowKey, { row }] of spaceRows) {
    if (keys.has(rowKey)) continue;
    row.remove();
    spaceRows.delete(rowKey);
  }
  for (const item of spaces) {
    const { space, count } = item;
    const rowKey = item.key ?? space;
    let entry = spaceRows.get(rowKey);
    if (!entry) {
      const row = document.createElement('li');
      row.className = 'space-row';
      const name = document.createElement('bdi');
      name.className = 'space-name';
      name.dir = 'auto';
      name.textContent = spaceLabel(space);
      const countLabel = document.createElement('span');
      countLabel.className = 'space-count';
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = tr('closeSpace', 'Close');
      close.setAttribute('aria-label', tr('closeSpaceLabel', 'Close the tabs in space $1', [isolate(spaceLabel(space))]));
      close.onclick = () => {
        closingSpace = rowKey;
        closeFeedback.textContent = '';
        updateCloseConfirmation();
        closeModal.showModal();
      };
      row.append(name, countLabel, close);
      spacesList.append(row);
      entry = { row, countLabel, count, space };
      spaceRows.set(rowKey, entry);
    }
    entry.count = count;
    entry.space = space;
    const formattedCount = numbers.format(count);
    if (entry.countLabel.textContent !== formattedCount) entry.countLabel.textContent = formattedCount;
  }
  updateCloseConfirmation();
  nameAgents();
}

function isolate(text: string): string {
  return `\u2068${text}\u2069`;
}

function updateCloseConfirmation(): void {
  if (closingSpace === undefined || closePending) return;
  const entry = spaceRows.get(closingSpace);
  confirmClose.disabled = !entry;
  get('close-space-details').textContent = entry
    ? tr('closeSpaceConfirm', 'Space: $1. Tabs to close: $2.', [isolate(spaceLabel(entry.space)), numbers.format(entry.count)])
    : '';
  if (!entry) closeFeedback.textContent = unavailable();
}

function dismissCloseConfirmation(): void {
  closingSpace = undefined;
  closeModal.close();
}

get('cancel-close-space').onclick = () => { if (!closePending) dismissCloseConfirmation(); };
closeModal.addEventListener('cancel', event => {
  event.preventDefault();
  if (!closePending) dismissCloseConfirmation();
});
confirmClose.onclick = async () => {
  const rowKey = closingSpace;
  const entry = rowKey !== undefined ? spaceRows.get(rowKey) : undefined;
  if (rowKey === undefined || !entry || confirmClose.disabled) return;
  closePending = confirmClose.disabled = true;
  const cancel = get<HTMLButtonElement>('cancel-close-space');
  cancel.disabled = true;
  closeFeedback.textContent = '';
  const result = await requestChange('browsen:close-space', { space: entry.space, ...(rowKey !== entry.space && { key: rowKey }) });
  closePending = cancel.disabled = false;
  if (result === 'ok') {
    dismissCloseConfirmation();
    say(tr('spaceClosed', 'Space closed'), get('spaces'));
  }
  await refresh();
  if (result !== 'ok') closeFeedback.textContent = changeError(result);
};

const statuses = {
  panicked: ['statusPanicked', 'Stopped. Agents cannot act until you resume.'],
  waiting: ['statusWaiting', 'The agent is waiting for you'],
  own: ['statusOwn', 'The agent is using this tab'],
  shared: ['statusShared', 'This tab is shared with the agent'],
  active: ['statusActive', 'Connected · working in background'],
  taken: ['statusTaken', 'The agent no longer uses this tab. Share it to give it back.'],
  idle: ['statusIdle', 'No session in this tab'],
  disconnected: ['statusDisconnected', 'Browsen is disconnected'],
} as const;
const shareButton = get<HTMLButtonElement>('share-tab');
let currentTab: Status['currentTab'];

function showShareButton(state: Status): void {
  currentTab = state.currentTab;
  const visible = state.connected && !state.panicked && !!currentTab?.shareable && (currentTab.shared || !currentTab.own);
  shareButton.hidden = !visible;
  if (!visible || !currentTab) {
    shareButton.className = '';
    return;
  }
  shareButton.className = currentTab.shared ? 'shared' : '';
  shareButton.textContent = currentTab.shared
    ? tr('unshareTab', 'Stop sharing this tab')
    : tr('shareTab', 'Share this tab with the agent');
}

shareButton.addEventListener('click', async event => {
  if (!event.isTrusted || !currentTab?.shareable || held(shareButton)) return;
  shareButton.disabled = true;
  try {
    const result = await requestChange('browsen:share-tab', { tabId: currentTab.id, share: !currentTab.shared, origin: currentTab.origin });
    await refresh();
    if (result !== 'ok') say(changeError(result), shareButton);
  } finally {
    shareButton.disabled = false;
  }
});

// Replacing the files of a loaded extension leaves its old worker running beside the new pages.
const updatePending = (async () => {
  const disk: { version?: string } = await (await fetch(chrome.runtime.getURL('manifest.json'))).json();
  return !!disk.version && disk.version !== chrome.runtime.getManifest().version;
})().catch(() => false);

async function refresh(): Promise<void> {
  const request = ++version;
  const status = get('status');
  try {
    // Without an answer the popup would stay blank, with no way to share the tab and no reason why.
    const state: Status | false = await Promise.race([chrome.runtime.sendMessage({ type: 'browsen:status' }),
      new Promise<false>(resolve => { setTimeout(resolve, 5000, false); })]);
    if (request !== version) return;
    if (!state) throw new Error('Missing status');
    get('resume').hidden = !state.panicked;
    get('panic').hidden = !!state.panicked;
    get('panic').className = state.spaces?.length || state.runningCount || state.currentTab?.shared || state.currentTab?.own || state.sharedTabs?.length ? 'panic' : 'panic quiet';
    permissionSelect.disabled = !!state.panicked;
    const hasActivity = (state.runningCount ?? 0) > 0;
    // A tab the user opened stays in the agent's group, so its colour alone would say the agent still has it.
    let taken = false;
    const { currentTab: open } = state;
    if (chrome.tabGroups && open?.shareable && !open.own && !open.shared) void (async () => {
      const { groupId } = await chrome.tabs.get(open.id);
      if (!(groupId > 0)) return;
      const { title } = await chrome.tabGroups.get(groupId);
      if (request !== version || (!title?.startsWith('B·') && !title?.startsWith('Browsen · '))) return;
      taken = true;
      paintStatus();
    })().catch(() => undefined);
    paintStatus = () => {
      updateActivityLine();
      const statusName = state.panicked ? 'panicked' : !state.connected ? 'disconnected'
        : approvalRows.size ? 'waiting' : state.currentTab?.shared ? 'shared' : state.currentTab?.own ? 'own' : taken ? 'taken' : hasActivity ? 'active' : 'idle';
      const [label, fallback] = statuses[statusName];
      status.dataset.state = ['shared', 'own', 'waiting'].includes(statusName) ? 'active' : statusName === 'taken' ? 'idle' : statusName;
      status.textContent = tr(label, fallback);
      const help = get('status-help');
      help.hidden = statusName !== 'disconnected';
      help.textContent = tr('disconnectedHelp', 'Open your agent app, such as Claude or Codex, and use Browsen from it.');
      void updatePending.then(pending => {
        if (pending && request === version) status.textContent = `${tr(label, fallback)}. ${tr('updatePending', 'Browsen was updated. Reload it on the extensions page to use the new version.')}`.replace('..', '.');
      });
    };
    paintStatus();
    showRecording(state.recording);
    showShareButton(state);
    showActivity(state);
    const shortcut = get('panic-key');
    const binding = state.shortcuts['panic-stop'];
    // Found by the tester on 2026-12-24: Chrome leaves out a shortcut that is taken, and nothing said there was no quick way to stop.
    shortcut.hidden = !binding;
    get('panic-none').hidden = !!binding;
    if (binding) {
      const kbd = document.createElement('kbd');
      kbd.dir = 'ltr';
      kbd.textContent = binding;
      shortcut.replaceChildren(kbd);
    }
  } catch {
    if (request !== version) return;
    paintStatus = () => undefined;
    status.dataset.state = 'error';
    status.textContent = tr('statusUnavailable', 'Could not check the status');
    for (const id of ['recording', 'spaces', 'shared-tabs', 'activity', 'share-tab', 'shortcuts']) get(id).hidden = true;
    activeRecording = null;
    showActivity({ connected: false, shortcuts: {} });
  }
}

const unavailable = () => tr('stepUnavailable', 'This step is unavailable. Check the current status before trying again.');
const changeError = (result: 'unavailable' | 'unconfirmed') => result === 'unavailable' ? unavailable()
  : tr('changeUnconfirmed', 'Could not confirm the change. Reopen this popup and check whether it was applied before trying again.');

async function requestChange(type: string, fields: object): Promise<'ok' | 'unavailable' | 'unconfirmed'> {
  try {
    return await chrome.runtime.sendMessage({ type, ...fields }) ? 'ok' : 'unavailable';
  } catch {
    return 'unconfirmed';
  }
}

async function send(type: string, fields: object = {}, button?: HTMLButtonElement): Promise<void> {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  const feedbackBefore = feedback.textContent;
  try {
    const result = await requestChange(type, fields);
    await refresh();
    if (result === 'ok') {
      if (feedback.textContent === feedbackBefore) say('', get('resume'));
    } else if (closeModal.open) closeFeedback.textContent = changeError(result);
    else say(changeError(result), get('resume'));
  } finally {
    if (button) button.disabled = false;
  }
}

const panicButton = get<HTMLButtonElement>('panic');
const resumeButton = get<HTMLButtonElement>('resume');
panicButton.onclick = () => void send('browsen:panic', {}, panicButton);
resumeButton.addEventListener('click', event => {
  if (!event.isTrusted) return;
  void send('browsen:resume', {}, resumeButton);
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && !sender.tab && message?.type === 'browsen:refresh') {
    void refresh();
    void showApprovals().catch(() => undefined);
  }
});
void refresh();
