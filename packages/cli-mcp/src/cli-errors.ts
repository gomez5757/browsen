import { withBridge } from './bridge.js';
import { readStatus } from './status.js';

// What a person at the terminal reads. The hints in error-hints.ts are for agents.
const TEXTS: Record<string, string> = {
  INVALID_LOGIN_URL: 'Esa dirección no vale. Escríbela completa, con https:// delante, por ejemplo: browsen login https://banco.es/entrar',
  INVALID_LOGIN_ARGS: 'Faltan datos o sobran. Uso: browsen login <url> [--account=<pista>] [--browser=chrome|brave|edge]',
  LOGIN_ACTION_FAILED: 'No se ha podido entrar: la página no ha respondido como se esperaba o la pestaña se ha cerrado. Ábrela en el navegador, mira cómo ha quedado y repite la orden, o entra tú a mano.',
  ACTION_NOT_ALLOWED: 'Browsen no lo permite y no ha cambiado nada. Si la orden cambia algo, añade --interactive. Si ya lo llevaba, el nivel de permisos es «Solo leer»: cámbialo en el menú de la extensión.',
  PANIC_ACTIVE: 'Browsen está parado porque alguien pulsó «Parar ya». Para seguir, pulsa «Reanudar» en el menú de la extensión, en cada navegador.',
  NO_EXTENSION_CONNECTED: 'No hay ningún navegador conectado a Browsen. Abre el navegador con la extensión activada y repite la orden. Si sigue igual: browsen doctor',
  BROWSER_NOT_CONNECTED: 'Ese navegador no está conectado a Browsen. Ábrelo con la extensión activada y repite la orden, o elige otro. Mira cuáles hay con: browsen status',
  PROFILE_NOT_CONNECTED: 'Ese perfil del navegador no está conectado a Browsen. Mira cuáles hay con: browsen status',
  EXTENSION_DISCONNECTED: 'El navegador se ha desconectado a mitad. Mira en la página si llegó a hacerse antes de repetir la orden.',
  APPROVAL_DENIED: 'No se ha hecho: el permiso se rechazó o nadie contestó a tiempo.',
  APPROVAL_TIMEOUT: 'No se ha hecho: nadie contestó al permiso a tiempo.',
  SITE_BLOCKED: 'Ese sitio está bloqueado. Mira las reglas con: browsen sites list',
  VERSION_INCOMPATIBLE: 'La orden y el programa de fondo son de versiones distintas. Actualiza Browsen y reinicia el navegador.',
  CAPABILITY_INCOMPATIBLE: 'La orden y el programa de fondo son de versiones distintas. Actualiza Browsen y reinicia el navegador.',
};

export async function explain(error: unknown, status = () => withBridge(readStatus)): Promise<string> {
  const { message, code } = error instanceof Error ? error as NodeJS.ErrnoException : { message: '', code: undefined };
  const option = /'([^']+)'/.exec(message)?.[1]?.replace(/ <value>$/, '') ?? '';
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return `No existe la opción ${option}. Mira las que hay añadiendo --help a la orden.`;
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    return /does not take/.test(message) ? `La opción ${option} no lleva ningún valor.` : `Falta el valor de la opción ${option}. Escríbelo detrás, así: ${option.split(', ').at(-1)}=valor`;
  }
  if (code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') return `Sobra «${option}». Mira cómo se escribe añadiendo --help a la orden.`;
  const known = /^([A-Z][A-Z\d]*(?:_[A-Z\d]+)+)(?::([\w ,()-]+)$|[.:]|$)/.exec(message);
  if (known) {
    const [, name = '', detail] = known;
    // The stop outlives the browser and the background process, so nobody sees «Reanudar» until a browser opens.
    if (name === 'PANIC_ACTIVE' && await status().then(({ connectedExtensions }) => !connectedExtensions, () => false)) {
      return 'No hay ningún navegador conectado a Browsen, y la última vez quedó parado con «Parar ya». Abre el navegador y pulsa «Reanudar» en el menú de la extensión. (PANIC_ACTIVE)';
    }
    const text = Object.hasOwn(TEXTS, name) ? TEXTS[name] : 'Browsen no ha podido hacerlo.';
    return `${text} (${detail || !Object.hasOwn(TEXTS, name) ? message : name})`;
  }
  if (/^The (?:bridge|panic)\b/.test(message)) return `Browsen no ha confirmado la orden, así que puede haberse hecho o no. Compruébalo antes de repetirla. (${message})`;
  if (error instanceof SyntaxError) return 'El archivo no contiene JSON válido.';
  return message || 'La orden ha fallado.';
}
