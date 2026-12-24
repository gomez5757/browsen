import { z } from 'zod';

const field = z.strictObject({
  label: z.string().trim().min(1).max(256).optional(),
  ref: z.string().min(1).max(256).optional(),
  type: z.enum(['text', 'date', 'amount', 'integer', 'nif', 'cif', 'nie', 'iban', 'email', 'phone', 'postal_code']),
  required: z.boolean().optional(),
}).refine(value => (value.label === undefined) !== (value.ref === undefined), 'Pass exactly one: label or ref');

export const ExtractFieldsSchema = z.strictObject({
  tabId: z.int().nonnegative(),
  fields: z.record(z.string().min(1).max(128), field)
    .refine(fields => Object.keys(fields).length <= 30).meta({ maxProperties: 30 }),
});
