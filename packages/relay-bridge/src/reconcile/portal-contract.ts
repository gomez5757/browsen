const required = ['reference', 'amount', 'currency'] as const;
type Field = (typeof required)[number];

/** Check one table's live or captured column headers, in column order. */
export function checkPortalContract(headers: readonly string[],
  labels: Readonly<Partial<Record<Field, string>>> = {}) {
  const normalized = headers.map(header => header.trim().toLowerCase());
  const columns: Partial<Record<Field, number>> = {};
  const missing: Field[] = [];
  const ambiguous: Field[] = [];
  for (const field of required) {
    const label = (labels[field] ?? field).trim().toLowerCase();
    const index = normalized.indexOf(label);
    if (!label || index === -1) missing.push(field);
    else if (index !== normalized.lastIndexOf(label)) ambiguous.push(field);
    else columns[field] = index;
  }
  for (const field of required) {
    const index = columns[field];
    if (index !== undefined && required.some(other => other !== field && columns[other] === index)) {
      ambiguous.push(field);
    }
  }
  for (const field of ambiguous) delete columns[field];
  return { compatible: missing.length === 0 && ambiguous.length === 0, columns, missing, ambiguous };
}
