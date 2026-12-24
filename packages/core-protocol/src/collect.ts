import { z } from 'zod';
import { IdSchema, ownObject } from './common.js';

export const CollectSnapshotSchema = ownObject(z.strictObject({
  snapshotId: IdSchema, ownerId: IdSchema.optional(),
}));
export type CollectSnapshot = z.infer<typeof CollectSnapshotSchema>;

const collectionId = z.string().regex(/^c_[a-z0-9]{10,30}$/);
const integer = (min: number, max: number) => z.int().min(min).max(max);
export const CollectSchema = z.strictObject({
  url: z.string().max(2048).refine(value => URL.canParse(value) && /^(https:|http:\/\/(localhost|127\.0\.0\.1)[:/])/i.test(new URL(value).href) &&
    !new URL(value).username && !new URL(value).password, 'url must be https:// (or http://localhost) without user or password; for another page open it first and pass tabId.').optional(),
  tabId: z.int().nonnegative().optional(), jobId: collectionId.optional(), into: collectionId.optional(),
  stop: z.literal(true).optional(), resume: z.literal(true).optional(),
  source: z.enum(['auto', 'api', 'dom']).optional(), preset: z.enum(['auto', 'none', 'x_posts']).optional(),
  match: z.string().min(1).max(200).optional(),
  items: z.strictObject({
    path: z.string().min(1).max(200).optional(), key: z.string().min(1).max(100).optional(),
    fields: z.record(z.string().min(1).max(100), z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(10)]))
      .refine(fields => Object.keys(fields).length <= 30).optional(),
  }).optional(),
  until: z.strictObject({
    count: integer(1, 20000).optional(), before: z.iso.date().optional(),
    idle: integer(2, 20).optional(), minutes: integer(1, 240).optional(),
  }).optional(),
  more: z.strictObject({ name: z.string().min(1).max(200), role: z.enum(['button', 'link']).optional() }).optional(),
  fresh: z.boolean().optional(), wait: z.number().transform(value => Math.min(3600, Math.max(0, Math.round(value)))).optional(), previewRows: integer(0, 20).optional(),
  space: z.string().min(1).max(40).optional(), browser: z.enum(['chrome', 'brave', 'edge', 'opera', 'vivaldi', 'firefox']).optional(),
}).refine(args => args.jobId
  ? Object.keys(args).every(key => ['jobId', 'stop', 'resume', 'wait', 'previewRows', 'browser'].includes(key)) && !(args.stop && args.resume)
  : (args.url === undefined) !== (args.tabId === undefined) && !args.stop && !args.resume,
  'Provide one of url, tabId or jobId. stop and resume need jobId.');

export type CollectArgs = z.infer<typeof CollectSchema>;
