import { createHash } from 'node:crypto';
import type { ActionDecision } from '@browsen/core-protocol';
import type { Guardian, LiveTarget } from '../guardian/engine.js';
import { delimitUntrustedPageContent } from '../reliability/prompt-injection.js';
import { sanitizeOutput } from '../security/log-sanitizer.js';

interface NativeTool {
  readonly name: string;
  readonly origin: string;
  readonly source: WindowProxy | null;
}

interface ModelContext {
  getTools(): Promise<readonly NativeTool[]>;
  executeTool(tool: NativeTool, input: object): Promise<string>;
}

type WebMcpDocument = Pick<Document, 'defaultView'> & { readonly modelContext?: ModelContext };
type CallTarget = Pick<LiveTarget, 'principal' | 'document' | 'origin'> & { grantId: string };

export function detectWebMcp(document: WebMcpDocument): ModelContext | undefined {
  try {
    const context = document.modelContext;
    return context && typeof context.getTools === 'function' && typeof context.executeTool === 'function'
      ? context : undefined;
  } catch {
    return undefined;
  }
}

/** The local approval UI uses this same binding for the displayed name and exact JSON arguments. */
export function webMcpRequest(target: CallTarget, name: string, argumentsJson: string) {
  const digest = createHash('sha256').update(argumentsJson).digest('hex');
  return { ...target, action: { kind: 'webmcp_call' as const, tool: JSON.stringify([name, digest]) } };
}

/** Dispatch in a trusted driver context, using a native tool handle from this document. */
export async function executeWebMcp(options: {
  guardian: Guardian;
  target: CallTarget;
  readLiveTarget: () => LiveTarget;
  document: WebMcpDocument;
  tool: NativeTool | undefined;
  argumentsJson: string;
  approval?: { id: string; expiresAt: number };
  knownSecrets?: readonly string[];
}): Promise<Exclude<ActionDecision, { decision: 'allow' }> |
  { decision: 'dom_fallback' } | { decision: 'executed'; content: string } | { decision: 'unknown_result' }> {
  const { document, tool, target, argumentsJson } = options;
  if (!tool || !document.defaultView || tool.source !== document.defaultView || tool.origin !== target.origin) {
    return { decision: 'dom_fallback' };
  }
  let input: unknown;
  try {
    input = JSON.parse(argumentsJson);
  } catch {
    return { decision: 'deny', code: 'POLICY_DENIED' };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { decision: 'deny', code: 'POLICY_DENIED' };
  const context = detectWebMcp(document);
  if (!context) return { decision: 'dom_fallback' };
  const request = webMcpRequest(target, tool.name, argumentsJson);
  const decision = options.guardian.authorize(request, options.readLiveTarget(), options.approval);
  if (decision.decision !== 'allow') return decision;
  try {
    const result = await context.executeTool(tool, input);
    return { decision: 'executed', content: delimitUntrustedPageContent(sanitizeOutput(result, options.knownSecrets)) };
  } catch {
    return { decision: 'unknown_result' };
  }
}
