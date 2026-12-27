type Annotations = Partial<Record<'readOnlyHint' | 'consequentialHint' | 'untrustedContentHint' | 'debugging', boolean>>;
type Tool = { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: Annotations; source?: Window };
type ModelContext = { getTools(): Promise<Tool[]>; executeTool(tool: Tool, input: object, options: { signal: AbortSignal }): Promise<unknown> };
type LegacyContext = { listTools(): Tool[]; executeTool(name: string, input: string): Promise<unknown> };
type CallResult = { status: 'ok'; output: unknown } | { status: 'navigated' } | { status: 'error'; error: string };
type CallGuard = { url: string; timeOrigin: number; fingerprint: string };
export type WebmcpListResult = { available: boolean; tools: { name: string; fingerprint?: string; title: string; description: string; inputSchema: string | null; inputSchemaTruncated?: true; annotations: Annotations }[] };
export type WebmcpCallResult = CallResult;

export async function webmcp(name?: string | null, input?: object | string | null, timeoutMs?: number, guard?: CallGuard, requested?: string | null): Promise<WebmcpListResult | CallResult | { url: string; timeOrigin: number; list: WebmcpListResult } | null> {
  const isFn = (v: unknown) => typeof v === 'function', isS = (v: unknown): v is string => typeof v === 'string';
  // Compare the entire descriptor, including the parts omitted from the public listing.
  const fingerprint = (t: Tool) => JSON.stringify([t.name, t.title, t.description, t.inputSchema, t.annotations]);
  const get = () => {
    const m = (document as Document & { modelContext?: ModelContext }).modelContext;
    const l = (navigator as Navigator & { modelContextTesting?: LegacyContext }).modelContextTesting;
    return isFn(m?.getTools) && isFn(m?.executeTool) ? { m, list: () => m!.getTools() }
      : isFn(l?.listTools) && isFn(l?.executeTool) ? { l, list: () => Promise.resolve(l!.listTools()) } : 0;
  };
  if (name === undefined || name === null) {
    if (name === null && input !== null && location.origin !== input) return null;
    const c = get();
    const list: WebmcpListResult = !c ? { available: false, tools: [] } : {
      available: true,
      tools: (await c.list()).filter(t => (t.source === undefined || t.source === window) && isS(t.name)).map(t => {
        const annotations: Annotations = {};
        for (const k of ['readOnlyHint', 'consequentialHint', 'untrustedContentHint', 'debugging'] as const) {
          if (typeof t.annotations?.[k] === 'boolean') annotations[k] = t.annotations[k];
        }
        const s = t.inputSchema, j = (isS(s) ? s : JSON.stringify(s ?? null)) ?? 'null';
        return {
          ...(requested === t.name && { fingerprint: fingerprint(t) }),
          name: t.name, title: isS(t.title) ? t.title : '', description: isS(t.description) ? t.description.slice(0, 500) : '',
          inputSchema: j.length <= 4000 ? j : null, ...(j.length > 4000 && { inputSchemaTruncated: true as const }), annotations,
        };
      }),
    };
    return name === null ? { url: location.href, timeOrigin: performance.timeOrigin, list } : list;
  }
  const arg = isS(input) ? JSON.parse(input) as object : input!;
  const ac = new AbortController(), W = 'WEBMCP_', err = (error: string): CallResult => ({ status: 'error', error });
  let tm: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<CallResult>(r => { tm = setTimeout(() => { ac.abort(); r(err(W + 'TIMEOUT')); }, timeoutMs); });
    const exec = async (): Promise<CallResult> => {
      const same = () => !guard || (location.href === guard.url && performance.timeOrigin === guard.timeOrigin);
      if (!same()) return err('DOCUMENT_CHANGED');
      const c = get();
      if (!c) return err(W + 'UNAVAILABLE');
      const tools = await c.list();
      if (ac.signal.aborted) return err(W + 'TIMEOUT');
      if (!same()) return err('DOCUMENT_CHANGED');
      const matches = tools.filter(x => x.name === name && (x.source === undefined || x.source === window));
      const t = matches[0];
      if (!t) return err(W + 'TOOL_NOT_FOUND');
      if (matches.length !== 1 || (guard && guard.fingerprint !== fingerprint(t))) return err(W + 'TOOL_CHANGED');
      const output = c.m ? await c.m.executeTool(t, arg, { signal: ac.signal }) : await c.l!.executeTool(name, JSON.stringify(arg));
      return output === null ? { status: 'navigated' } : { status: 'ok', output };
    };
    return await Promise.race([timeout, exec()]);
  } catch { return err(W + (ac.signal.aborted ? 'TIMEOUT' : 'FAILED')); } finally { clearTimeout(tm); }
}

export const webmcpList = webmcp;
export const webmcpCall = webmcp;
