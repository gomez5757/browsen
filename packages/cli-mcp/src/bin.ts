#!/usr/bin/env node

import { closeBridge } from './bridge-lifecycle.js';

const [command = 'mcp', ...args] = process.argv.slice(2);
const help: Record<string, [string, string]> = {
  setup: ['prepara la extensión y la une a tu asistente', 'setup --client claude-code'],
  init: ['añade Browsen a la configuración de tu asistente', 'init claude-code --mode interactive'],
  doctor: ['comprueba la instalación y dice qué falla', 'doctor chrome'],
  status: ['dice si el navegador está conectado', 'status'],
  permisos: ['muestra o sube el nivel de permisos', 'permisos subir ask_sensitive'],
  sites: ['permite o bloquea sitios para el agente', 'sites block banco.es'],
  registro: ['enseña lo que ha hecho el agente un día', 'registro 2026-12-24'],
  panic: ['para todo lo que hace el agente. Se reanuda en el menú de la extensión', 'panic'],
  login: ['entra en un sitio con una cuenta guardada', 'login https://sitio.es/entrar'],
  auth: ['dice qué gestores de contraseñas puede usar', 'auth providers'],
  bitwarden: ['usa Bitwarden para entrar en los sitios', 'bitwarden'],
  update: ['actualiza Browsen desde un paquete descargado', 'update --offline kit.zip --sha256 HASH'],
  uninstall: ['quita Browsen de este equipo', 'uninstall --dry-run'],
  run: ['lanza una herramienta suelta', 'run browsen_tabs'],
  exec: ['lanza una acción interna, para depurar', 'exec tabs.list'],
  bench: ['resume un archivo de mediciones', 'bench medidas.json'],
  mcp: ['conexión que usa el asistente; no se lanza a mano', 'mcp --mode interactive'],
  daemon: ['proceso de fondo; arranca solo', 'daemon'],
  version: ['dice la versión instalada', 'version'],
};
const options: Record<string, [string, string][]> = {
  permisos: [['permisos', 'dice el nivel de ahora'], ['permisos subir <nivel>', 'lo sube a read_only (Solo leer), ask_all (Preguntar todo) o ask_sensitive (Preguntar lo delicado). Se baja en el menú de la extensión']],
  sites: [['sites list [--json]', 'enseña los sitios permitidos y bloqueados'], ['sites allow <sitio>', 'permite un sitio. Si permites alguno, los demás quedan cerrados'],
    ['sites block <sitio>', 'bloquea un sitio y lo que cuelga de él; con *.banco.es, solo lo que cuelga'], ['sites remove <sitio>', 'quita la regla de ese sitio'],
    ['sites check <url...> [--json]', 'dice si el agente puede entrar en esas direcciones'], ['sites clear [--allow | --block]', 'borra todas las reglas, o solo las de permitir o las de bloquear']],
  panic: [['panic', 'para todo lo que hace el agente'], ['panic --status', 'dice si está parado'],
    ['panic --reset', 'termina de reanudar cuando ya has pulsado «Reanudar» en cada navegador; --clear hace lo mismo'], ['--json', 'responde en JSON']],
  bitwarden: [['bitwarden', 'pide tu contraseña maestra y deja la sesión abierta para Browsen'], ['bitwarden olvidar', 'olvida esa sesión']],
  run: [['run <herramienta> [argumentos.json]', 'los argumentos se leen de un archivo'], ['--interactive', 'deja usar herramientas que cambian algo; sin ella solo se lee']],
  exec: [['exec <acción> [argumentos.json]', 'los argumentos se leen de un archivo'], ['--interactive', 'deja hacer acciones que cambian algo; sin ella solo se lee'],
    ['--browser=chrome|brave|edge', 'elige el navegador']],
  bench: [['bench <mediciones.json>', 'resume el archivo'], ['--svg <nuevo.svg>', 'guarda además una tarjeta con el resumen']],
};
const ownHelp = ['doctor', 'setup', 'update', 'uninstall', 'init', 'login'];

/** The commands closest to a mistyped one. Two slips at most, and fewer in a short word. */
function similar(typed: string): string {
  const word = typed.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/^-+/, '');
  const alias: Record<string, string> = { ayuda: 'help', estado: 'status', sitios: 'sites', permissions: 'permisos', permiso: 'permisos', log: 'registro', parar: 'panic', stop: 'panic', desinstalar: 'uninstall', actualizar: 'update', instalar: 'setup' };
  const distance = (a: string, b: string) => {
    const rows = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i || j ? i + j : 0));
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      rows[i]![j] = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] ? rows[i - 2]![j - 2]! + 1 : Infinity);
    }
    return rows[a.length]![b.length]!;
  };
  const near = Object.hasOwn(alias, word) ? [alias[word]!] : ['help', ...Object.keys(help)].map(name => ({ name, off: distance(word, name) }))
    .filter(({ name, off }) => off <= (Math.min(word.length, name.length) < 5 ? 1 : 2)).sort((a, b) => a.off - b.off).slice(0, 1).map(({ name }) => name);
  return near.length ? ` ¿Querías decir «browsen ${near[0]}»?` : '';
}

try {
  const asksHelp = args.some(arg => arg === '--help' || arg === '-h');
  if (['version', '--version', '-v'].includes(command)) {
    const { readFileSync } = await import('node:fs');
    console.log((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version);
  } else if (['help', '--help', '-h'].includes(command) || (asksHelp && Object.hasOwn(help, command) && !ownHelp.includes(command))) {
    const topic = asksHelp ? command : args[0];
    const known = topic !== undefined && Object.hasOwn(help, topic) ? help[topic] : undefined;
    if (topic !== undefined && !known) throw new Error(`No existe la orden «${topic}».${similar(topic)} Míralas con browsen help.`);
    const more = topic !== undefined && Object.hasOwn(options, topic) ? '\n\nOpciones:\n' + options[topic]!.map(([name, text]) => `  ${name}\n      ${text}`).join('\n')
      : ownHelp.includes(topic ?? '') ? `\nOpciones: browsen ${topic} --help` : '';
    console.log(known ? `browsen ${topic}: ${known[0]}\nEjemplo: browsen ${known[1]}${more}`
      : `Browsen deja que tu asistente de IA use tu navegador.\n\n${Object.entries(help).map(([name, [text]]) => `  ${name.padEnd(10)} ${text}`).join('\n')}\n\nDetalle de una orden: browsen help <orden>`);
  } else if (['doctor', 'setup', 'update', 'uninstall'].includes(command) && asksHelp) {
    const usage = command === 'doctor'
      ? 'doctor [chrome|brave|edge|firefox] [--extension-id <id>]'
      : command === 'setup'
        ? 'setup [--browser chrome,brave] [--source <dir>] [--user-data-dir <dir>] [--profile <nombre>] [--state-dir <dir>] [--extension-id <id>] [--client <cliente>] [--config <ruta>] [--resume --code <codigo>] [--dry-run]'
        : command === 'uninstall' ? 'uninstall [--dry-run]' : 'update (--offline <kit.zip> --sha256 <hash> | --resume) [--dry-run]';
    const text = 'Uso: browsen ' + usage + ' [--json]';
    console.log(args.includes('--json') ? JSON.stringify({ help: text }) : text);
  } else switch (command) {
    case 'mcp':
      if (process.stdin.isTTY) console.error('Esperando a un asistente de IA. Esta orden la lanza él; para ver las demás: browsen help');
      await (await import('./mcp-server.js')).main(args); break;
    case 'init': await (await import('./init.js')).main(args); break;
    case 'doctor': await (await import('./doctor.js')).main(args); break;
    case 'update': await (await import('./update.js')).main(args); break;
    case 'uninstall': await (await import('./uninstall.js')).main(args); break;
    case 'setup': {
      const url = new URL('./setup.js', import.meta.url);
      const { existsSync } = await import('node:fs');
      if (!existsSync(url)) throw new Error('Esta distribución no incluye setup. Instala el kit completo de Browsen.');
      await (await import(url.href)).main(args);
      break;
    }
    case 'auth': await (await import('./auth.js')).main(args); break;
    case 'login': await (await import('./login.js')).main(args); break;
    case 'panic': await (await import('./panic.js')).main(args); break;
    case 'daemon': await (await import('./daemon.js')).main(args); break;
    case 'status': await (await import('./status.js')).main(args); break;
    case 'sites': await (await import('./sites.js')).main(args); break;
    case 'permisos': await (await import('./permissions.js')).main(args); break;
    case 'registro': (await import('./registro.js')).main(args); break;
    case 'bitwarden': await (await import('./bitwarden.js')).main(args); break;
    case 'bench': await (await import('./bench.js')).main(args); break;
    case 'run': await (await import('./run.js')).main(args); break;
    case 'exec': await (await import('./run.js')).exec(args); break;
    default: throw new Error(`No existe la orden «${command}».${similar(command)} Míralas con browsen help.`);
  }
} catch (error) {
  console.error(`browsen: ${await (await import('./cli-errors.js')).explain(error)}`);
  process.exitCode = 1;
} finally {
  if (command !== 'daemon' && command !== 'sites' && command !== 'registro' && !['help', '--help', '-h'].includes(command)) {
    closeBridge();
  }
}
