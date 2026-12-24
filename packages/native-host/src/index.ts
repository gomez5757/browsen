export * from './native-stdio.js';
export * from './transport.js';
export * from './installer.js';
export { detectConfinement, manifestLocation } from './platform/paths.js';
export { posixLauncher } from './platform/launcher.js';
export { activeRelease } from './windows.js';
import type { runHost as startHost } from './host-main.js';

export const runHost: typeof startHost = async (...args) => (await import('./host-main.js')).runHost(...args);
