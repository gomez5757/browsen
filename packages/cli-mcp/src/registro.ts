import { ActivityLog, localLogDay, shownOutcome } from '@browsen/relay-bridge/activity-log';

export function main(args: string[]): void {
  if (args.length > 1) throw new Error('Uso: browsen registro [AAAA-MM-DD]');
  const day = args[0] ?? localLogDay();
  try {
    const entries = new ActivityLog().read(day);
    if (!entries.length) console.log(`No hay actividad el ${day}.`);
    for (const entry of entries) {
      const location = [entry.origin, entry.browser].filter(Boolean).join(' · ') || 'Sin web';
      const outcome = entry.outcome === 'ok' ? 'Correcto' : `${shownOutcome({ ...entry, approved: undefined }).trim()} (${entry.outcome})`;
      console.log(`${entry.time} | ${location} | ${entry.summary} | ${outcome} (${entry.durationMs} ms)`);
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_LOG_DAY') {
      throw new Error('Elige una fecha con el formato AAAA-MM-DD, entre hoy y hace 90 días.');
    }
    throw new Error('No se pudo leer el registro.');
  }
}
