import { z } from 'zod';
import { inheritedField } from './own-fields.js';

export function withOwnFields<Schema extends z.ZodType>(
  schema: Schema,
  fields: readonly string[] | (() => readonly string[]) = [],
): Schema {
  // Check before Zod reads the input while preserving object composition and union dispatch.
  const run = schema._zod.run;
  schema._zod.run = (payload, context) => {
    if (typeof fields === 'function') fields = fields();
    const field = inheritedField(payload.value, fields);
    if (field === undefined) return run(payload, context);
    payload.issues.push({ code: 'custom', input: payload.value, path: [field], message: 'Expected an own property' });
    return payload;
  };
  return schema;
}

const ownObjects = new WeakSet<z.ZodObject>();

export function ownObject<Schema extends z.ZodObject>(schema: Schema): Schema {
  if (ownObjects.has(schema)) return schema;
  ownObjects.add(schema);
  // Zod's object combinators construct their clones through this per-instance constructor.
  schema._zod.constr = new Proxy(schema._zod.constr, {
    construct(Constructor, [def]) {
      const clone = new Constructor(def);
      if (!(clone instanceof z.ZodObject)) throw new TypeError('Expected a Zod object clone');
      return ownObject(clone);
    },
  });
  return withOwnFields(schema, () => Object.keys(schema.shape));
}

export const IdSchema = z.string().min(1).max(256).refine(value => value.trim() === value);
export const TimestampSchema = z.iso.datetime({ precision: 0 }).or(z.iso.datetime({ precision: 3 }));

// Canonical URL origins include any non-default port and exclude paths and credentials.
export const OriginSchema = z.string().max(2048).refine(value => {
  if (value.includes('*')) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}, 'Expected a canonical HTTP(S) origin');
