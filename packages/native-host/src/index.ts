export * from './native-stdio.js';
export * from './transport.js';
export * from './installer.js';
import type { runHost as startHost } from './host-main.js';

export const runHost: typeof startHost = async (...args) => (await import('./host-main.js')).runHost(...args);
