import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { evaluate, requireAuthority } from './authority.js';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverScope } from './transport.js';
import type { NetworkPeek } from './network-peek.js';

const optionsSchema = z.strictObject({
  timeoutMs: z.int().positive().max(2_147_483_647),
  quietMs: z.int().positive().max(60_000).default(150),
  spinnerSelectors: z.array(z.string().min(1)).max(32).default(['[role="progressbar"]', '[aria-busy="true"]']),
  condition: z.strictObject({ selector: z.string().min(1), state: z.enum(['visible', 'hidden', 'present', 'absent']) }),
});

export type WaitOptions = z.input<typeof optionsSchema>;
export type WaitReason = 'dom_busy' | 'network_pending' | 'spinner_visible' | 'condition_unmet';
export type WaitResult = { settled: true } | { settled: false; code: 'TIMEOUT'; reasons: WaitReason[] };

interface DomProbe { calm: boolean; spinnerVisible: boolean; conditionMet: boolean }

async function probeDom(origin: string, quietMs: number, budget: number, options: z.output<typeof optionsSchema>) {
  if (location.origin !== origin) return { stale: true } as const;
  const visible = (element: Element): boolean => {
    const style = getComputedStyle(element);
    return style.visibility === 'visible' && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  let changedAt = performance.now();
  const observer = new MutationObserver(() => { changedAt = performance.now(); });
  observer.observe(document, { attributes: true, characterData: true, childList: true, subtree: true });

  function sample(): DomProbe {
    const elements = Array.from(document.querySelectorAll(options.condition.selector));
    const anyVisible = elements.some(visible);
    const conditionMet = {
      present: elements.length > 0, absent: elements.length === 0, visible: anyVisible, hidden: !anyVisible,
    }[options.condition.state];
    const spinnerVisible = options.spinnerSelectors.some(selector => Array.from(document.querySelectorAll(selector)).some(visible));
    if (observer.takeRecords().length > 0) changedAt = performance.now();
    const calm = performance.now() - changedAt >= quietMs;
    return { calm, spinnerVisible, conditionMet };
  }

  try {
    const deadline = changedAt + budget;
    let state = sample();
    while (performance.now() < deadline && (!state.calm || state.spinnerVisible || !state.conditionMet)) {
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(0, deadline - performance.now()))));
      state = sample();
    }
    return state;
  } catch {
    return { invalid: true } as const;
  } finally {
    observer.disconnect();
  }
}

export async function waitSettled(
  transport: CdpTransport, network: NetworkPeek, scope: DriverScope, input: WaitOptions, signal: AbortSignal,
): Promise<WaitResult> {
  const options = optionsSchema.parse(input);
  const tabId = scope.document.tabId;
  const deadline = performance.now() + options.timeoutMs;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const operation = AbortSignal.any([signal, timeout]);
  let reasons: WaitReason[] = ['dom_busy', 'condition_unmet'];
  while (performance.now() < deadline && !operation.aborted) {
    const target = requireAuthority(transport, scope, { kind: 'wait' });
    const before = network.activity(tabId);
    const budget = Math.max(1, Math.min(deadline - performance.now() - 10, options.quietMs + 75));
    try {
      const expression = '(' + probeDom.toString() + ')(' + [
        scope.origin, options.quietMs, budget, options,
      ].map(value => JSON.stringify(value)).join(',') + ')';
      const probe = await evaluate<Awaited<ReturnType<typeof probeDom>>>(transport, tabId, target, expression, operation);
      if ('stale' in probe) throw new DriverError('STALE_REF', 'Document changed');
      if ('invalid' in probe) throw new DriverError('INVALID_REQUEST', 'Invalid DOM condition or spinner selector');
      signal.throwIfAborted();
      requireAuthority(transport, scope, { kind: 'wait' });
      const after = network.activity(tabId);
      reasons = [];
      if (!probe.calm) reasons.push('dom_busy');
      if (after.pending > 0 || after.version !== before.version) reasons.push('network_pending');
      if (probe.spinnerVisible) reasons.push('spinner_visible');
      if (!probe.conditionMet) reasons.push('condition_unmet');
      if (reasons.length === 0) return { settled: true };
      await delay(Math.min(25, Math.max(0, deadline - performance.now())), undefined, { signal: operation });
    } catch (error) {
      signal.throwIfAborted();
      if (!timeout.aborted) throw error;
    }
  }
  signal.throwIfAborted();
  if (network.activity(tabId).pending > 0 && !reasons.includes('network_pending')) reasons.push('network_pending');
  return { settled: false, code: 'TIMEOUT', reasons };
}
