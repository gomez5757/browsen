/// <reference lib="es2023.intl" />

import type { Action, Grant } from '@browsen/core-protocol';
import { renderHandover } from '../overlay/banner.js';

interface Status {
  connected: boolean;
  panicked?: boolean;
  revoked: boolean;
  active?: { color: string };
  offer?: { token: string; origin: string; mode: Grant['mode'] };
  handover?: string;
  approval?: { token: string; origin: string; action: Action };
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
const modal = get<HTMLDialogElement>('approval');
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
const spaceRows = new Map<string, { row: HTMLLIElement; countLabel: HTMLSpanElement; count: number }>();
let closingSpace: string | undefined;
let closePending = false;
let approvalToken: string | undefined;
let version = 0;

const labels: Record<Action['kind'], string> = {
  snapshot: tr('actionSnapshot', 'Read the page'), click: tr('actionClick', 'Click an item'),
  fill: tr('actionFill', 'Enter text'), fill_pii: tr('actionFillPii', 'Fill in personal data'),
  scroll: tr('actionScroll', 'Scroll the page'), navigate: tr('actionNavigate', 'Open an address'),
  payment: tr('actionPayment', 'Make a payment'), send: tr('actionSend', 'Send'),
  oauth: tr('actionOauth', 'Connect an account'), sensitive_change: tr('actionSensitiveChange', 'Make a sensitive change'),
  network_summary: tr('actionNetworkSummary', 'View a connection summary'),
};

for (const id of ['panic', 'modal-panic', 'panic-label']) get(id).textContent = tr('cmdPanicStop', 'Stop now');
get('pin-label').textContent = tr('cmdPinToPrompt', 'Use this detail');
get('approval-title').textContent = tr('approvalTitle', 'Allow this action?');
get('approve').textContent = tr('approve', 'Approve');
get('deny').textContent = tr('deny', 'Deny');
get('grant').textContent = tr('grant', 'Allow in this tab');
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

function showApproval(item: Status['approval']): void {
  if (item?.token === approvalToken) return;
  approvalToken = item?.token;
  get('approval-feedback').textContent = '';
  const details = get('details');
  details.replaceChildren();
  if (!item) { modal.close(); return; }
  function row(label: string, value: string, direction: 'auto' | 'ltr' = 'auto'): void {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.dir = direction;
    description.textContent = value;
    details.append(term, description);
  }
  const { action } = item;
  row(tr('site', 'Site'), item.origin, 'ltr');
  row(tr('action', 'Action'), labels[action.kind]);
  if ('recipient' in action) row(tr('recipient', 'Recipient'), action.recipient);
  if ('change' in action) row(tr('change', 'Change'), action.change);
  if ('url' in action) row(tr('address', 'Address'), action.url, 'ltr');
  if (action.kind === 'payment') {
    const { value, scale, currency } = action.amount;
    const format = new Intl.NumberFormat(language, { minimumFractionDigits: scale, maximumFractionDigits: scale });
    // The protocol value is an integer string. Intl accepts decimal strings without rounding through Number.
    const decimal = `${value}e-${scale}` as `${number}`;
    row(tr('amount', 'Amount'), `${format.format(decimal)} ${currency}`, 'ltr');
  }
  if (!modal.open) modal.showModal();
}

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
  active: ['statusActive', 'Session active in this tab'],
  revoked: ['statusRevoked', 'Permission withdrawn. Your approval is needed to start again.'],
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
    const statusName = state.panicked ? 'panicked' : state.active ? 'active' : state.revoked ? 'revoked'
      : state.connected ? 'idle' : 'disconnected';
    const [label, fallback] = statuses[statusName];
    status.dataset.state = statusName;
    status.textContent = tr(label, fallback);
    get('panel').style.setProperty('--agent', state.active?.color ?? 'transparent');
    showActivity(state);
    const offer = get('offer');
    offer.hidden = !state.offer;
    const mode = state.offer?.mode === 'strict_read' ? tr('modeReadOnly', 'Read only') : tr('modeInteractive', 'Interactive assistance');
    const offerText = offer.querySelector('p')!;
    offerText.replaceChildren();
    if (state.offer) {
      const origin = document.createElement('bdi');
      origin.dir = 'ltr';
      origin.textContent = state.offer.origin;
      offerText.append(`${mode} · `, origin);
    }
    get('grant').dataset.token = state.offer?.token ?? '';
    for (const [id, key] of [['panic-key', 'panic-stop'], ['pin-key', 'pin-to-prompt']] as const) {
      const shortcut = get(id);
      const binding = state.shortcuts[key];
      if (binding) {
        const kbd = document.createElement('kbd');
        kbd.dir = 'ltr';
        kbd.textContent = binding;
        shortcut.replaceChildren(kbd);
      } else {
        shortcut.textContent = tr('shortcutUnassigned', 'No shortcut assigned');
      }
    }
    renderHandover(get('handover'), state.handover,
      tr('handoverInstructions', 'Your turn: finish this step and click Continue.'),
      tr('handoverContinue', 'Continue'));
    showApproval(state.approval);
  } catch {
    if (request !== version) return;
    status.dataset.state = 'error';
    status.textContent = tr('statusUnavailable', 'Could not check the status');
    for (const id of ['offer', 'handover', 'spaces', 'activity']) get(id).hidden = true;
    showActivity({ connected: false, revoked: false, shortcuts: {} });
    showApproval(undefined);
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
    const target = modal.open ? get('approval-feedback') : closeModal.open ? closeFeedback : feedback;
    target.textContent = changeError(result);
  }
}

for (const id of ['panic', 'modal-panic']) get(id).onclick = () => void send('browsen:panic');
get('resume').onclick = () => void send('browsen:resume');
get('grant').onclick = () => void send('browsen:grant', { token: get('grant').dataset.token });
get('continue').onclick = () => void send('browsen:continue', { token: get('continue').dataset.token });
function decide(approved: boolean): void {
  // One decision per approval: a double click must not send a second, failing one.
  const token = approvalToken;
  if (!token || get<HTMLButtonElement>('approve').disabled) return;
  get<HTMLButtonElement>('approve').disabled = get<HTMLButtonElement>('deny').disabled = true;
  void send('browsen:decision', { token, approved }).finally(() => {
    get<HTMLButtonElement>('approve').disabled = get<HTMLButtonElement>('deny').disabled = false;
  });
}
get('approve').onclick = () => decide(true);
get('deny').onclick = () => decide(false);
modal.addEventListener('cancel', event => { event.preventDefault(); decide(false); });
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && !sender.tab && message?.type === 'browsen:refresh') void refresh();
});
void refresh();
