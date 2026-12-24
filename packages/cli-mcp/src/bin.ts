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
  panic: ['para todo lo que hace el agente, o lo reanuda', 'panic --reset'],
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
};

try {
  const asksHelp = args.some(arg => arg === '--help' || arg === '-h');
  if (['help', '--help', '-h'].includes(command) || (asksHelp && Object.hasOwn(help, command) && !['doctor', 'setup', 'update', 'uninstall', 'init', 'login'].includes(command))) {
    const topic = asksHelp ? command : args[0];
    const known = topic !== undefined && Object.hasOwn(help, topic) ? help[topic] : undefined;
    console.log(known ? `browsen ${topic}: ${known[0]}\nEjemplo: browsen ${known[1]}`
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
    default: throw new Error(`No existe la orden «${command}». Míralas con browsen help.`);
  }
} catch (error) {
  console.error(`browsen: ${error instanceof Error ? error.message : 'Command failed.'}`);
  process.exitCode = 1;
} finally {
  if (command !== 'daemon' && command !== 'sites' && command !== 'registro' && !['help', '--help', '-h'].includes(command)) {
    closeBridge();
  }
}
