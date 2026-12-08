import { readFile, writeFile } from 'node:fs/promises';
import { exportSavingsCard, formatSavings, SavingsEvidenceSchema } from './hud.js';

export async function main(args: string[]): Promise<void> {
  const [file, flag, card] = args;
  if (!file || (args.length !== 1 && (args.length !== 3 || flag !== '--svg' || !card))) {
    throw new Error('Usage: browsen bench <token-evidence.json> [--svg <new-file.svg>]');
  }
  const evidence = SavingsEvidenceSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
  if (!evidence.success) throw new Error('Expected completed, equivalentOutcome, baselineTokens, browsenTokens and basis (measured or estimated).');
  console.log(formatSavings(evidence.data));
  if (card) {
    const svg = exportSavingsCard(evidence.data, { optIn: true });
    if (!svg) throw new Error('Comparable completed task evidence is required to export a card.');
    await writeFile(card, svg, { flag: 'wx' });
  }
}
