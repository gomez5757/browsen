export function inheritedField(input: unknown, fields: readonly string[]): string | number | undefined {
  if (typeof input !== 'object' || input === null) return;

  if (Array.isArray(input)) {
    for (let index = 0; index < input.length; index++) {
      if (!Object.hasOwn(input, index)) return index;
    }
    return;
  }

  for (const field of fields) {
    if (!Object.hasOwn(input, field) && field in input) return field;
  }
  for (const field in input) {
    if (!Object.hasOwn(input, field)) return field;
  }
}
