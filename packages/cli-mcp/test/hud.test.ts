import { expect, it } from 'vitest';
import { computeSavings, exportSavingsCard, formatSavings } from '../src/hud.js';
import type { SavingsEvidence } from '../src/hud.js';

const evidence: SavingsEvidence = {
  completed: true, equivalentOutcome: true, baselineTokens: 1000, browsenTokens: 750, basis: 'measured',
};

it('labels estimates and measurements, and reports negative savings as extra tokens', () => {
  expect(computeSavings(evidence)).toEqual({ tokens: 250, percent: 25, basis: 'measured' });
  expect(formatSavings(evidence)).toBe('Medición: 250 tokens ahorrados (25 %).');
  expect(formatSavings({ ...evidence, basis: 'estimated', browsenTokens: 1250 }))
    .toBe('Estimación: 250 tokens adicionales (25 %).');
  expect(formatSavings({ ...evidence, baselineTokens: 0 })).toBe('Medición: 750 tokens adicionales.');
});

it('suppresses savings for incomplete or incomparable tasks and only exports on opt-in', () => {
  expect(computeSavings({ ...evidence, completed: false })).toBeNull();
  expect(exportSavingsCard({ ...evidence, equivalentOutcome: false }, { optIn: true })).toBeNull();
  expect(exportSavingsCard(evidence, { optIn: false })).toBeNull();
  expect(exportSavingsCard({ ...evidence, basis: 'estimated' }, { optIn: true }))
    .toContain('Estimación: 250 tokens ahorrados (25 %).');
});
