import type { Action, DocumentTarget, ElementRef, Recipe } from '@browsen/core-protocol';
import { sameDocument } from '@browsen/core-protocol';
import { RecordedRecipeSchema, parameterValueSchemas } from './recorder.js';

type Step = Recipe['steps'][number];
type TargetAction = Extract<Step['action'], { selector: string }>;
type Impact = 'ordinary' | 'amount' | 'recipient' | 'payment' | 'unknown';

interface Candidate {
  element: ElementRef;
  impact: Impact;
}

export interface RecipeDriver {
  target(origin: string): Promise<DocumentTarget>;
  // Inspect and classify against the live document. An outdated selector returns no candidates.
  locate(target: DocumentTarget, action: TargetAction): Promise<readonly Candidate[]>;
  repair?(target: DocumentTarget, action: TargetAction): Promise<readonly Candidate[]>;
  // Route through the Guardian and revalidate the document and action at dispatch.
  executeAuthorized(target: DocumentTarget, action: Action): Promise<'applied' | 'denied' | 'uncertain'>;
  requestApproval(request: RecipeApproval): Promise<void>;
}

export interface RecipeApproval {
  recipeHash: string;
  stepId: string;
  target: DocumentTarget;
  action: TargetAction;
  reason: 'ambiguous' | 'sensitive';
  candidates: readonly Candidate[];
}

type RunState =
  | { status: 'completed' }
  | { status: 'paused'; approval: RecipeApproval }
  | { status: 'blocked' | 'uncertain'; stepId: string };
export type RecipeRunResult = RunState & { llmCalls: 0; appliedSteps: string[] };

export async function runRecipe(input: unknown, values: Readonly<Record<string, unknown>>,
  driver: RecipeDriver): Promise<RecipeRunResult> {
  const { recipe, parameters, sha256 } = RecordedRecipeSchema.parse(input);
  const bindings = new Map<string, string>();
  for (const [name, type] of Object.entries(parameters)) {
    const value = parameterValueSchemas[type].parse(Object.hasOwn(values, name) ? values[name] : undefined);
    bindings.set(name, String(value));
  }
  const appliedSteps: string[] = [];
  const result = (state: RunState): RecipeRunResult => ({ ...state, llmCalls: 0, appliedSteps });
  for (const step of recipe.steps) {
    const target = await driver.target(step.origin);
    if (target.origin !== step.origin) return result({ status: 'blocked', stepId: step.stepId });
    let action: Action;
    if (step.action.kind === 'click' || step.action.kind === 'fill') {
      const requested = step.action.kind === 'fill' ? {
        ...step.action,
        text: step.action.text.replace(/\{\{([a-zA-Z_][a-zA-Z_0-9]*)\}\}/g, (_match, name: string) => bindings.get(name)!),
      } : step.action;
      let candidates = await driver.locate(target, requested);
      if (candidates.length === 0 && driver.repair) candidates = await driver.repair(target, requested);
      const candidate = candidates[0];
      if (!candidate || candidates.some(item => !sameDocument(item.element.document, target.document))) {
        return result({ status: 'blocked', stepId: step.stepId });
      }
      if (candidates.length !== 1 || candidate.impact !== 'ordinary') {
        const approval: RecipeApproval = {
          recipeHash: sha256, stepId: step.stepId, target, action: requested, candidates,
          reason: candidates.length !== 1 ? 'ambiguous' : 'sensitive',
        };
        await driver.requestApproval(approval);
        return result({ status: 'paused', approval });
      }
      action = requested.kind === 'fill'
        ? { kind: 'fill', element: candidate.element, text: requested.text }
        : { kind: 'click', element: candidate.element };
    } else {
      action = step.action;
    }
    // A transport failure during dispatch can leave the side effect committed.
    const outcome = await driver.executeAuthorized(target, action).catch(() => 'uncertain' as const);
    if (outcome !== 'applied') {
      return result({ status: outcome === 'denied' ? 'blocked' : 'uncertain', stepId: step.stepId });
    }
    appliedSteps.push(step.stepId);
  }
  return result({ status: 'completed' });
}
