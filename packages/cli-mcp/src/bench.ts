import { readFile, writeFile } from 'node:fs/promises';
import { exportSavingsCard, formatSavings, SavingsEvidenceSchema } from './hud.js';

export async function main(args: string[]): Promise<void> {
  const [file, flag, card] = args;
  if (!file || (args.length !== 1 && (args.length !== 3 || flag !== '--svg' || !card))) {
    throw new Error('Uso: browsen bench <mediciones.json> [--svg <nuevo.svg>]');
  }
  const evidence = SavingsEvidenceSchema.safeParse(JSON.parse(await readFile(file, 'utf8').catch(() => { throw new Error(`No se puede leer el archivo ${file}.`); })));
  if (!evidence.success) throw new Error('Al archivo le faltan datos o no valen: completed, equivalentOutcome, baselineTokens, browsenTokens y basis (measured o estimated).');
  console.log(formatSavings(evidence.data));
  if (card) {
    const svg = exportSavingsCard(evidence.data, { optIn: true });
    if (!svg) throw new Error('La tarjeta solo se guarda con una tarea acabada y con el mismo resultado en las dos mediciones.');
    await writeFile(card, svg, { flag: 'wx' });
  }
}
