import { z } from 'zod';
import { IdSchema, ownObject, withOwnFields } from './common.js';

export const LIVE_ACTIONS = [
  'tabs.list', 'tabs.open', 'spaces.list', 'space.close', 'tab.close', 'tab.snapshot', 'tab.tree',
  'tab.read', 'tab.screenshot', 'tab.diagnostics', 'tab.timings', 'tab.tables', 'tab.fields', 'tab.state_blocks',
  'tab.fetch', 'tab.wait', 'tab.run', 'tab.act', 'tab.set_files', 'user.handover', 'download.watch',
  'tab.recipe_record', 'tab.collect', 'tab.accessibility', 'tab.webmcp_list', 'tab.webmcp_call',
  'tab.storage', 'tab.session_export', 'tab.session_import',
  'extension.reload', 'auth.silent_login', 'permissions.get', 'permissions.raise', 'permissions.schedule', 'permissions.batch',
  'notify.recipe',
] as const;
export type LiveActionName = typeof LIVE_ACTIONS[number];

export const BrowserSchema = z.enum(['chrome', 'brave', 'edge', 'opera', 'vivaldi', 'firefox']);
const browser = BrowserSchema.optional();
const tabId = z.int().nonnegative();
const url = z.url({ protocol: /^https?$/ });
export const OpenInputSchema = ownObject(z.strictObject({
  url, space: z.string().min(1).max(40).optional(), browser, reuseExisting: z.boolean().optional(),
}));
export type OpenInput = z.infer<typeof OpenInputSchema>;

const treeOptions = {
  maxChars: z.int().min(500).max(100_000).optional(), interactiveOnly: z.boolean().optional(),
  filter: z.string().optional(), scope: z.string().regex(/^e\d{1,9}$/).optional(), diff: z.boolean().optional(),
};
export const BatchTreeItemSchema = z.union([
  ownObject(z.strictObject({ key: IdSchema, tabId, ...treeOptions })),
  ownObject(z.strictObject({ key: IdSchema, open: z.union([url, OpenInputSchema]), ...treeOptions })),
]);
export type BatchTreeItem = z.infer<typeof BatchTreeItemSchema>;
const uniqueKeys = (items: { key: string }[]) => new Set(items.map(item => item.key)).size === items.length;
export const BatchTreeInputSchema = z.union([
  ownObject(z.strictObject({
    items: withOwnFields(z.array(BatchTreeItemSchema).min(1).max(10).refine(uniqueKeys, 'Duplicate key')), browser,
  })),
  ownObject(z.strictObject({
    jobId: IdSchema, afterVersion: z.int().nonnegative().optional(), waitMs: z.int().nonnegative().optional(),
    cancel: z.boolean().optional(), browser,
  })),
]);
export type BatchTreeInput = z.infer<typeof BatchTreeInputSchema>;
export const TreeInputSchema = z.union([
  ownObject(z.strictObject({ tabId, ...treeOptions, browser })), BatchTreeInputSchema,
]);
export type TreeInput = z.infer<typeof TreeInputSchema>;

const result = ownObject(z.strictObject({
  key: IdSchema, status: z.enum(['pending', 'running', 'ok', 'failed', 'cancelled']),
  tabId: tabId.optional(), observationId: IdSchema.optional(), extract: z.json().optional(),
  truncated: z.boolean(), confirmed: z.boolean(), reason: z.string().min(1).optional(),
}));
export const BatchTreeResponseSchema = ownObject(z.strictObject({
  items: withOwnFields(z.array(result).min(1).max(10).refine(uniqueKeys, 'Duplicate key')),
  jobId: IdSchema.optional(), version: z.int().nonnegative(), done: z.boolean(),
}));
export type BatchTreeResponse = z.infer<typeof BatchTreeResponseSchema>;
export function matchesBatchOrder(input: readonly BatchTreeItem[], response: BatchTreeResponse): boolean {
  return input.length === response.items.length && input.every(({ key }, i) => key === response.items[i]?.key);
}

export const EvalStepSchema = ownObject(z.strictObject({
  do: z.literal('eval'), code: z.string().max(32_768).regex(/\S/),
  world: z.enum(['MAIN', 'ISOLATED']).default('ISOLATED'),
  timeoutMs: z.int().min(1).max(30_000).optional(), saveResult: z.boolean().optional(),
}));
export type EvalStep = z.infer<typeof EvalStepSchema>;
