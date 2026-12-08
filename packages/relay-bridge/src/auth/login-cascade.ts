import type { PiiScrubber } from '../pii/scrubber.js';
import type { PasswordManagerAccount, PasswordManagerHub } from './password-managers.js';
import type { SessionKeepAlive } from './session-keepalive.js';
import { normalizeLoginOrigin } from './vault.js';
import type { BlindLoginField, BlindLoginTokens, CredentialVault } from './vault.js';

export type LoginWall = 'captcha' | 'passkey' | 'sms_or_push';
export type LoginHandoverReason = LoginWall | 'panic_stop' | 'blocked_origin' | 'origin_changed' |
  'missing_credentials' | 'missing_totp' | 'login_failed';

const messages: Record<LoginHandoverReason, { es: string; en: string }> = {
  captcha: { es: 'Completa la comprobación CAPTCHA para continuar.', en: 'Complete the CAPTCHA to continue.' },
  passkey: { es: 'Confirma el acceso con tu llave de acceso.', en: 'Confirm sign-in with your passkey.' },
  sms_or_push: { es: 'Introduce el código SMS o confirma el aviso en tu dispositivo.', en: 'Enter the SMS code or approve the prompt on your device.' },
  panic_stop: { es: 'La parada de emergencia ha detenido el inicio de sesión.', en: 'Emergency stop halted sign-in.' },
  blocked_origin: { es: 'El inicio de sesión en segundo plano está bloqueado para este sitio.', en: 'Background sign-in is blocked for this site.' },
  origin_changed: { es: 'La página ha cambiado de sitio. Completa el inicio de sesión en el navegador.', en: 'The page moved to a different site. Finish signing in in the browser.' },
  missing_credentials: { es: 'Inicia sesión en el navegador para continuar.', en: 'Sign in in the browser to continue.' },
  missing_totp: { es: 'Introduce el código de tu app de autenticación.', en: 'Enter the code from your authenticator app.' },
  login_failed: { es: 'Completa el inicio de sesión en el navegador.', en: 'Finish signing in in the browser.' },
};

export type SilentLoginResult =
  | { status: 'already_authenticated' | 'authenticated' }
  | { status: 'account_selection_required'; accounts: PasswordManagerAccount[] }
  | { status: 'handover_required'; reason: LoginHandoverReason; message: { es: string; en: string } };

export interface LoginFormTarget {
  origin: string;
  documentId: string;
  submitOrigin: string;
}

type LoginForm = LoginFormTarget & { kind: 'login_form' | 'totp_form' };
export type LoginPage =
  | LoginForm
  | { origin: string; kind: 'authenticated' | 'unknown' | LoginWall };

export interface SilentLoginDriver {
  inspect(signal: AbortSignal): Promise<LoginPage>;
  /** Subscribe for this session only. Dispose on tab closure and on the returned unsubscribe. */
  observe(listener: () => void): () => void;
  /**
   * Trusted local browser code. Verify the live document, actual field and submit destination
   * at each read and again before submission. Honor cancellation, including during submission.
   * Submit only if every required field was filled and the verified target is still current.
   * Keep values inside the browser fill operation and out of snapshots, traces and logs.
   */
  submit(
    form: Readonly<LoginForm>,
    take: (field: BlindLoginField, live: Readonly<LoginFormTarget>) => string | undefined,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface SilentLoginOptions {
  origin: string;
  sessionId: string;
  vault?: CredentialVault;
  passwordManagers?: PasswordManagerHub;
  accountHint?: string;
  scrubber: PiiScrubber;
  driver: SilentLoginDriver;
  panicSignal: AbortSignal;
  isBlocked(origin: string): boolean;
  onResumed?(): void;
  keepAlive?: {
    manager: SessionKeepAlive;
    renew(origin: string, signal: AbortSignal): Promise<'active' | 'expired'>;
  };
}

function boundedStep<T>(parent: AbortSignal, run: (signal: AbortSignal) => Promise<T>, revoke?: () => void): Promise<T> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(20_000)]);
  let abort!: () => void;
  const result = new Promise<T>((resolve, reject) => {
    abort = () => {
      revoke?.();
      reject(signal.reason);
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run(signal);
    }).then(resolve, reject);
  });
  return result.finally(() => signal.removeEventListener('abort', abort));
}

function watchHandover(options: SilentLoginOptions, origin: string, onAuthenticated: () => void): void {
  const { driver, panicSignal, onResumed } = options;
  if (!onResumed || panicSignal.aborted) return;
  let active = true;
  let checking = false;
  let pending = false;
  let unsubscribe: (() => void) | undefined;
  const stop = () => {
    if (!active) return;
    active = false;
    panicSignal.removeEventListener('abort', stop);
    unsubscribe?.();
  };
  const check = async () => {
    if (!active) return;
    if (checking) {
      pending = true;
      return;
    }
    checking = true;
    try {
      const state = await boundedStep(panicSignal, signal => driver.inspect(signal));
      if (active && !panicSignal.aborted && state.kind === 'authenticated' &&
          normalizeLoginOrigin(state.origin) === origin) {
        stop();
        onAuthenticated();
        onResumed();
      }
    } catch {
      // Navigating or closing a tab can interrupt a probe.
    } finally {
      checking = false;
      if (pending) {
        pending = false;
        void check();
      }
    }
  };
  try {
    panicSignal.addEventListener('abort', stop, { once: true });
    unsubscribe = driver.observe(() => void check());
    if (!active) unsubscribe();
    // The user may already have finished before the subscription was registered.
    void check();
  } catch {
    stop();
  }
}

export async function runSilentLoginCascade(options: SilentLoginOptions): Promise<SilentLoginResult> {
  const { driver, vault, scrubber, sessionId, panicSignal, keepAlive } = options;
  let origin: string;
  try {
    origin = normalizeLoginOrigin(options.origin);
  } catch {
    return { status: 'handover_required', reason: 'origin_changed', message: { ...messages.origin_changed } };
  }
  const startKeepAlive = () => {
    if (keepAlive && !panicSignal.aborted && !options.isBlocked(origin)) {
      keepAlive.manager.track(origin, (signal) =>
        options.isBlocked(origin) || panicSignal.aborted
          ? Promise.resolve('active')
          : keepAlive.renew(origin, signal));
    }
  };
  const handover = (reason: LoginHandoverReason): SilentLoginResult => {
    watchHandover(options, origin, startKeepAlive);
    return { status: 'handover_required', reason, message: { ...messages[reason] } };
  };
  const stopReason = (): LoginHandoverReason | undefined => {
    if (panicSignal.aborted) return 'panic_stop';
    if (options.isBlocked(origin)) return 'blocked_origin';
    return undefined;
  };
  const wall = (page: LoginPage): LoginWall | undefined => {
    if (page.kind === 'captcha' || page.kind === 'passkey' || page.kind === 'sms_or_push') return page.kind;
    return undefined;
  };
  let tokens: BlindLoginTokens | undefined;
  const revoke = () => {
    if (tokens) for (const ref of Object.values(tokens)) scrubber.revokeOpaqueRef(ref);
  };
  const inspect = () => boundedStep(panicSignal, signal => driver.inspect(signal), revoke);
  const submit = async (form: LoginForm, fields: readonly BlindLoginField[]): Promise<boolean> => {
    if (normalizeLoginOrigin(form.submitOrigin) !== origin || !form.documentId) return false;
    const expected = Object.freeze({ ...form });
    const remaining = new Set(fields);
    let open = true;
    try {
      await boundedStep(panicSignal, signal => driver.submit(expected, (field, live) => {
        if (!open || signal.aborted || stopReason() || !remaining.has(field) || live.documentId !== expected.documentId ||
            normalizeLoginOrigin(live.origin) !== origin || normalizeLoginOrigin(live.submitOrigin) !== origin) {
          return undefined;
        }
        const ref = tokens?.[field];
        if (!ref) return undefined;
        const value = scrubber.reinjectOpaqueRef(ref, { sessionId, sourceOrigin: origin, targetField: field });
        if (value !== undefined) remaining.delete(field);
        return value;
      }, signal), revoke);
      return remaining.size === 0;
    } finally {
      open = false;
    }
  };

  try {
    if (panicSignal.aborted) return handover('panic_stop');
    panicSignal.addEventListener('abort', revoke, { once: true });
    let page = await inspect();
    if (panicSignal.aborted) return handover('panic_stop');
    if (normalizeLoginOrigin(page.origin) !== origin) return handover('origin_changed');
    if (page.kind === 'authenticated') {
      startKeepAlive();
      return { status: 'already_authenticated' };
    }
    const initialWall = wall(page);
    if (initialWall) return handover(initialWall);
    const blocked = stopReason();
    if (blocked) return handover(blocked);
    if (page.kind !== 'login_form') return handover('missing_credentials');
    if (normalizeLoginOrigin(page.submitOrigin) !== origin || !page.documentId) return handover('login_failed');
    if (options.passwordManagers) {
      const result = await options.passwordManagers.resolve({
        origin, sessionId, scrubber, signal: panicSignal,
        ...(vault ? { vault } : {}),
        ...(options.accountHint === undefined ? {} : { accountHint: options.accountHint }),
      });
      if (result.status === 'ready') tokens = result.tokens;
      if (result.status === 'PANIC_ACTIVE') return handover('panic_stop');
      const stopped = stopReason();
      if (stopped) return handover(stopped);
      if (result.status === 'account_selection_required') return result;
    } else {
      tokens = vault?.issueBlindTokens(origin, sessionId, scrubber);
    }
    if (!tokens) return handover('missing_credentials');
    if (!await submit(page, ['username', 'password'])) return handover(stopReason() ?? 'login_failed');

    page = await inspect();
    if (panicSignal.aborted) return handover('panic_stop');
    if (normalizeLoginOrigin(page.origin) !== origin) return handover('origin_changed');
    const afterPasswordWall = wall(page);
    if (afterPasswordWall) return handover(afterPasswordWall);
    if (page.kind === 'totp_form') {
      const blocked = stopReason();
      if (blocked) return handover(blocked);
      if (!tokens.totp) return handover('missing_totp');
      if (!await submit(page, ['totp'])) return handover(stopReason() ?? 'login_failed');
      page = await inspect();
      if (panicSignal.aborted) return handover('panic_stop');
      if (normalizeLoginOrigin(page.origin) !== origin) return handover('origin_changed');
      const afterTotpWall = wall(page);
      if (afterTotpWall) return handover(afterTotpWall);
    }
    if (page.kind !== 'authenticated') return handover('login_failed');
    startKeepAlive();
    return { status: 'authenticated' };
  } catch {
    return handover(panicSignal.aborted ? 'panic_stop' : 'login_failed');
  } finally {
    panicSignal.removeEventListener('abort', revoke);
    revoke();
  }
}
