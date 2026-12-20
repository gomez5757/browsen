#!/usr/bin/env node

import { closeBridge } from './bridge-lifecycle.js';

const [command = 'mcp', ...args] = process.argv.slice(2);

try {
  switch (command) {
    case 'mcp': await (await import('./mcp-server.js')).main(args); break;
    case 'init': await (await import('./init.js')).main(args); break;
    case 'doctor': await (await import('./doctor.js')).main(args); break;
    case 'auth': await (await import('./auth.js')).main(args); break;
    case 'login': await (await import('./login.js')).main(args); break;
    case 'panic': await (await import('./daemon.js')).panic(args); break;
    case 'daemon': await (await import('./daemon.js')).main(args); break;
    case 'status': await (await import('./status.js')).main(args); break;
    case 'sites': await (await import('./sites.js')).main(args); break;
    case 'permisos': await (await import('./permissions.js')).main(args); break;
    case 'registro': (await import('./registro.js')).main(args); break;
    case 'bitwarden': await (await import('./bitwarden.js')).main(args); break;
    case 'bench': await (await import('./bench.js')).main(args); break;
    case 'run': await (await import('./run.js')).main(args); break;
    case 'exec': await (await import('./run.js')).exec(args); break;
    case '--help':
    case '-h':
      console.log('browsen [mcp|init|doctor|auth|login|daemon|panic|status|sites|permisos|registro|bitwarden|bench|run|exec]');
      break;
    default: throw new Error(`Unknown command "${command}". Use browsen --help.`);
  }
} catch (error) {
  console.error(`browsen: ${error instanceof Error ? error.message : 'Command failed.'}`);
  process.exitCode = 1;
} finally {
  if (command !== 'daemon' && command !== 'sites' && command !== 'registro' && command !== '--help' && command !== '-h') {
    closeBridge();
  }
}
