import { z } from 'zod';

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const SavingsEvidenceSchema = z.strictObject({
  completed: z.boolean(),
  browsenTokens: tokenCount,
  baselineTokens: tokenCount,
  basis: z.enum(['measured', 'estimated']),
  equivalentOutcome: z.boolean(),
});

export type SavingsEvidence = z.infer<typeof SavingsEvidenceSchema>;

export function computeSavings(evidence: SavingsEvidence) {
  const data = SavingsEvidenceSchema.parse(evidence);
  if (!data.completed || !data.equivalentOutcome) return null;
  const tokens = data.baselineTokens - data.browsenTokens;
  const percent = data.baselineTokens === 0 ? null : tokens / data.baselineTokens * 100;
  return { tokens, percent, basis: data.basis };
}

export function formatSavings(evidence: SavingsEvidence): string {
  const savings = computeSavings(evidence);
  if (!savings) return 'Ahorro no disponible para esta tarea.';
  const { basis, tokens, percent } = savings;
  const label = basis === 'measured' ? 'Medición' : 'Estimación';
  const count = Math.abs(tokens).toLocaleString('es-ES');
  const rate = percent === null ? '' : ` (${Math.abs(percent).toLocaleString('es-ES', { maximumFractionDigits: 1 })} %)`;
  return `${label}: ${count} tokens ${tokens < 0 ? 'adicionales' : 'ahorrados'}${rate}.`;
}

export function exportSavingsCard(evidence: SavingsEvidence, options: { optIn: boolean }): string | null {
  if (!options.optIn || !computeSavings(evidence)) return null;
  // Only fixed labels and numeric aggregates reach the card.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="580" height="116" role="img" aria-label="Ahorro de tokens">
  <rect width="580" height="116" rx="14" fill="#162032"/>
  <text x="24" y="40" font-family="system-ui,sans-serif" font-size="22" fill="#fff">Browsen · Ahorro de tokens</text>
  <text x="24" y="79" font-family="system-ui,sans-serif" font-size="17" fill="#dde8ff">${formatSavings(evidence)}</text>
</svg>`;
}
