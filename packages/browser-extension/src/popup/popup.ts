/// <reference lib="es2023.intl" />

interface Status {
  connected: boolean;
  panicked?: boolean;
  shortcuts: Record<string, string>;
  runningCount?: number;
  spaces?: { space: string; count: number }[];
}

const tr = (key: string, fallback: string, values?: string[]) =>
  globalThis.chrome?.i18n?.getMessage?.(key, values) ||
  fallback.replace(/\$(\d+)/g, (placeholder, index: string) => values?.[Number(index) - 1] ?? placeholder);
const language = tr('languageTag', 'en');
document.documentElement.lang = language;
document.documentElement.dir = /^(ar|he)$/.test(language) ? 'rtl' : 'ltr';
const numbers = new Intl.NumberFormat(language);
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const closeModal = get<HTMLDialogElement>('close-space');
const confirmClose = get<HTMLButtonElement>('confirm-close-space');
const closeFeedback = get('close-space-feedback');
const feedback = get('feedback');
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
async function showPermission(): Promise<void> {
  const { permissionLevel } = await chrome.storage.local.get('permissionLevel');
  permissionSelect.value = typeof permissionLevel === 'string' &&
    permissionOptions.some(([level]) => level === permissionLevel) ? permissionLevel : 'ask_sensitive';
}
if (chrome.tabGroups && chrome.storage?.local) {
  void showPermission().then(() => { get('permissions').hidden = false; }).catch(() => undefined);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.permissionLevel) void showPermission().catch(() => undefined);
  });
  permissionSelect.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    permissionSelect.disabled = true;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:permission', level: permissionSelect.value })) throw new Error();
    } catch {
      feedback.textContent = tr('changeUnconfirmed', 'No se pudo confirmar el cambio.');
    } finally {
      await showPermission().catch(() => undefined);
      permissionSelect.disabled = false;
    }
  });
}
const viewerAccessSelect = get<HTMLSelectElement>('viewer-access-level');
const viewerAccessOptions = [
  ['off', 'Apagado'],
  ['agent', 'Solo pestañas del agente'],
  ['all', 'Todas las pestañas'],
];
get('viewer-access-label').textContent = tr('viewerAccessLabel', 'Visor en Orca');
for (const [value, label] of viewerAccessOptions) {
  const option = document.createElement('option');
  option.value = value ?? '';
  option.textContent = tr('viewerAccess_' + value, label ?? '');
  viewerAccessSelect.append(option);
}
async function showViewerAccess(): Promise<void> {
  const { viewerAccess } = await chrome.storage.local.get('viewerAccess');
  viewerAccessSelect.value = typeof viewerAccess === 'string' &&
    viewerAccessOptions.some(([value]) => value === viewerAccess) ? viewerAccess : 'agent';
}
if (chrome.tabGroups && chrome.storage?.local) {
  void showViewerAccess().then(() => { get('viewer-access').hidden = false; }).catch(() => undefined);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.viewerAccess) void showViewerAccess().catch(() => undefined);
  });
  viewerAccessSelect.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    viewerAccessSelect.disabled = true;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:viewer-access', access: viewerAccessSelect.value })) throw new Error();
    } catch {
      feedback.textContent = tr('changeUnconfirmed', 'No se pudo confirmar el cambio.');
    } finally {
      await showViewerAccess().catch(() => undefined);
      viewerAccessSelect.disabled = false;
    }
  });
}
type SitePermission = { host: string; expiresAt: number | null };
const sitePermissions = get('site-permissions');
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
    info.textContent = host + ' · ' + (expiresAt === null ? tr('permissionSiteNoExpiry', 'Sin caducidad') : siteExpiryFormat.format(expiresAt));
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
        feedback.textContent = tr('changeUnconfirmed', 'No se pudo confirmar el cambio.');
      } finally {
        remove.disabled = false;
      }
    });
    row.append(info, remove);
    return row;
  });
  siteList.replaceChildren(...rows);
  sitePermissions.hidden = !rows.length;
}
void showSitePermissions().catch(() => undefined);

// Permission prompts also wait here: Windows can hide the notification (Do not disturb).
const approvals = get('approvals');
const approvalList = get('approvals-list');
get('approvals-heading').textContent = tr('permissionPending', 'Permisos pendientes');
let approvalVersion = 0;
async function showApprovals(): Promise<void> {
  const version = ++approvalVersion;
  const pending = await chrome.runtime.sendMessage({ type: 'browsen:approvals' }) as { id: string; text: string; origin: string }[] | false;
  if (version !== approvalVersion || !Array.isArray(pending)) return;
  const rows = pending.map(({ id, text, origin }) => {
    const row = document.createElement('li');
    const info = document.createElement('span');
    info.textContent = origin ? `${text} · ${origin}` : text;
    const buttons = (['done', 'cancelled'] as const).map(answer => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = answer === 'done' ? tr('permissionAllow', 'Permitir') : tr('permissionCancel', 'Cancelar');
      button.addEventListener('click', async event => {
        if (!event.isTrusted) return;
        for (const other of buttons) other.disabled = true;
        try {
          if (!await chrome.runtime.sendMessage({ type: 'browsen:approval-answer', id, answer })) throw new Error();
        } catch {
          feedback.textContent = tr('changeUnconfirmed', 'No se pudo confirmar el cambio.');
        }
        await showApprovals();
      });
      return button;
    });
    row.append(info, ...buttons);
    return row;
  });
  approvalList.replaceChildren(...rows);
  approvals.hidden = !rows.length;
}
void showApprovals().catch(() => undefined);
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(key => key.startsWith('permissionSite:'))) {
    void showSitePermissions().catch(() => undefined);
  }
});
// Agents pick this browser profile with BROWSEN_PROFILE set to the same name.
const profileInput = get<HTMLInputElement>('profile-name');
get('profile-label').textContent = tr('profileLabel', 'Nombre de este perfil');
profileInput.placeholder = tr('profilePlaceholder', 'p. ej. Trabajo');
if (chrome.storage?.local) {
  void chrome.storage.local.get('profileName').then(({ profileName }) => {
    profileInput.value = typeof profileName === 'string' ? profileName : '';
    get('profile').hidden = false;
  }).catch(() => undefined);
  profileInput.addEventListener('change', async event => {
    if (!event.isTrusted) return;
    try {
      if (!await chrome.runtime.sendMessage({ type: 'browsen:profile', name: profileInput.value })) throw new Error();
      feedback.textContent = tr('profileSaved', 'Perfil guardado.');
    } catch {
      feedback.textContent = tr('changeUnconfirmed', 'No se pudo confirmar el cambio.');
    }
  });
}
const spaceRows = new Map<string, { row: HTMLLIElement; countLabel: HTMLSpanElement; count: number }>();
let closingSpace: string | undefined;
let closePending = false;
let version = 0;

for (const id of ['panic', 'panic-label']) get(id).textContent = tr('cmdPanicStop', 'Stop now');
get('resume').textContent = tr('resume', 'Resume Browsen');
get('spaces-heading').textContent = tr('spacesHeading', 'Agent spaces');
const openLog = get<HTMLButtonElement>('open-log');
openLog.textContent = tr('logOpen', 'Ver registro');
openLog.hidden = false;
openLog.onclick = () => {
  void chrome.tabs.create({ url: chrome.runtime.getURL('log/log.html') }).catch(() => {
    feedback.textContent = tr('logUnavailable', 'No se pudo abrir el registro.');
  });
};
const closeTabsLabel = tr('closeSpaceTabs', 'Close the tabs in this space');
get('close-space-title').textContent = closeTabsLabel;
confirmClose.textContent = closeTabsLabel;
get('cancel-close-space').textContent = tr('handoverCancel', 'Cancel');

function showActivity(state: Status): void {
  const activity = get('activity');
  const runningCount = state.runningCount ?? 0;
  const running = runningCount > 0;
  activity.hidden = !running;
  activity.textContent = running ? `${tr('runningActions', 'Running actions')}: ${numbers.format(runningCount)}` : '';

  const spacesSection = get('spaces');
  const spacesList = get('spaces-list');
  spacesSection.hidden = !state.spaces?.length;
  const spaces = state.spaces ?? [];
  const keys = new Set(spaces.map(({ space }) => space));
  for (const [space, { row }] of spaceRows) {
    if (keys.has(space)) continue;
    row.remove();
    spaceRows.delete(space);
  }
  for (const { space, count } of spaces) {
    let entry = spaceRows.get(space);
    if (!entry) {
      const row = document.createElement('li');
      row.className = 'space-row';
      const name = document.createElement('bdi');
      name.className = 'space-name';
      name.dir = 'auto';
      name.textContent = space;
      const countLabel = document.createElement('span');
      countLabel.className = 'space-count';
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = tr('closeSpace', 'Close');
      close.setAttribute('aria-label', tr('closeSpaceLabel', 'Close the tabs in space $1', [isolate(space)]));
      close.onclick = () => {
        closingSpace = space;
        closeFeedback.textContent = '';
        updateCloseConfirmation();
        closeModal.showModal();
      };
      row.append(name, countLabel, close);
      spacesList.append(row);
      entry = { row, countLabel, count };
      spaceRows.set(space, entry);
    }
    entry.count = count;
    const formattedCount = numbers.format(count);
    if (entry.countLabel.textContent !== formattedCount) entry.countLabel.textContent = formattedCount;
  }
  updateCloseConfirmation();
}

function isolate(text: string): string {
  return `\u2068${text}\u2069`;
}

function updateCloseConfirmation(): void {
  if (closingSpace === undefined || closePending) return;
  const entry = spaceRows.get(closingSpace);
  confirmClose.disabled = !entry;
  get('close-space-details').textContent = entry
    ? tr('closeSpaceConfirm', 'Space: $1. Tabs to close: $2.', [isolate(closingSpace), numbers.format(entry.count)])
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
  const space = closingSpace;
  if (space === undefined || confirmClose.disabled) return;
  closePending = confirmClose.disabled = true;
  const cancel = get<HTMLButtonElement>('cancel-close-space');
  cancel.disabled = true;
  closeFeedback.textContent = '';
  const result = await requestChange('browsen:close-space', { space });
  closePending = cancel.disabled = false;
  if (result === 'ok') {
    dismissCloseConfirmation();
    feedback.textContent = tr('spaceClosed', 'Space closed');
  }
  await refresh();
  if (result !== 'ok') closeFeedback.textContent = changeError(result);
};

const statuses = {
  panicked: ['statusPanicked', 'Stopped. Agents cannot act until you resume.'],
  idle: ['statusIdle', 'No session in this tab'],
  disconnected: ['statusDisconnected', 'Browsen is disconnected'],
} as const;

async function refresh(): Promise<void> {
  const request = ++version;
  const status = get('status');
  try {
    const state: Status | false = await chrome.runtime.sendMessage({ type: 'browsen:status' });
    if (request !== version) return;
    if (!state) throw new Error('Missing status');
    get('resume').hidden = !state.panicked;
    const statusName = state.panicked ? 'panicked' : state.connected ? 'idle' : 'disconnected';
    const [label, fallback] = statuses[statusName];
    status.dataset.state = statusName;
    status.textContent = tr(label, fallback);
    showActivity(state);
    const shortcut = get('panic-key');
    const binding = state.shortcuts['panic-stop'];
    if (binding) {
      const kbd = document.createElement('kbd');
      kbd.dir = 'ltr';
      kbd.textContent = binding;
      shortcut.replaceChildren(kbd);
    } else {
      shortcut.textContent = tr('shortcutUnassigned', 'No shortcut assigned');
    }
  } catch {
    if (request !== version) return;
    status.dataset.state = 'error';
    status.textContent = tr('statusUnavailable', 'Could not check the status');
    for (const id of ['spaces', 'activity']) get(id).hidden = true;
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

async function send(type: string, fields: object = {}): Promise<void> {
  const result = await requestChange(type, fields);
  await refresh();
  if (result === 'ok') {
    feedback.textContent = type === 'browsen:panic' ? tr('sessionsStopped', 'Sessions stopped') : '';
  } else {
    (closeModal.open ? closeFeedback : feedback).textContent = changeError(result);
  }
}

get('panic').onclick = () => void send('browsen:panic');
get('resume').onclick = () => void send('browsen:resume');
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && !sender.tab && message?.type === 'browsen:refresh') {
    void refresh();
    void showApprovals().catch(() => undefined);
  }
});
void refresh();
