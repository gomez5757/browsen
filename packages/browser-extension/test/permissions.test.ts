import { afterEach, expect, it, vi } from 'vitest';
import { approvalSource, approveNavigation, carriesData, classifyAction, ensurePermissionRules, isDelicate, NO_ASK_ALLOWS_FORCED, readLevel, riskyLink, updatePermission, type Level } from '../src/mv3/permissions.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['Share', 'sensitive_change'], ['Conceder acceso', 'sensitive_change'], ['Alterar permissões', 'sensitive_change'],
  ['Ajouter un administrateur', 'sensitive_change'], ['Zugriff gewähren', 'sensitive_change'], ['Trasferisci la proprietà', 'sensitive_change'],
  ['Delete forever', 'permanent_delete'], ['Vaciar la papelera', 'permanent_delete'], ['Excluir minha conta', 'permanent_delete'],
  ['Supprimer définitivement', 'permanent_delete'], ['Konto schließen', 'permanent_delete'], ['Svuota il cestino', 'permanent_delete'],
  // Found by the final tester on 2026-12-18: a word between the verb and "forever" hid the Spanish ones.
  ['Borrar archivo para siempre', 'permanent_delete'], ['Eliminar documento permanentemente', 'permanent_delete'],
  ['Eliminar todos los archivos definitivamente', 'permanent_delete'], ['Delete all files forever', 'permanent_delete'],
  ['Apagar o arquivo para sempre', 'permanent_delete'], ['Supprimer le fichier définitivement', 'permanent_delete'],
  ['Endgültig alle Dateien löschen', 'permanent_delete'], ['Elimina il file per sempre', 'permanent_delete'],
  ['Hacer el documento público', 'sensitive_change'], ['Compartir el archivo', 'sensitive_change'], ['Conceder el acceso', 'sensitive_change'],
  ['Tornar o arquivo público', 'sensitive_change'], ['Rendre le dossier public', 'sensitive_change'], ['Condividi il file', 'sensitive_change'],
  ['Make this repository public', 'sensitive_change'], ['Make the whole folder public', 'sensitive_change'],
  // ...and the same gap in giving access, handing over ownership and sharing.
  ['Grant full access to member', 'sensitive_change'], ['Transfer repository ownership', 'sensitive_change'],
  ['Compartir este proyecto con el equipo', 'sensitive_change'], ['Share this project with others', 'sensitive_change'],
  ["Partager ce dossier avec l'équipe", 'sensitive_change'], ['Dieses Dokument mit Team teilen', 'sensitive_change'],
  ['Otorgar acceso de edición', 'sensitive_change'], ['Conceder permiso de acceso total', 'sensitive_change'],
  ["Accorder l'accès complet", 'sensitive_change'], ['Vollen Zugriff gewähren', 'sensitive_change'],
  ['Neue Administratoren hinzufügen', 'sensitive_change'], ['Invitar a un nuevo administrador', 'sensitive_change'],
  ['Transferir la propiedad del proyecto', 'sensitive_change'], ['Trasferisci la piena proprietà', 'sensitive_change'],
  ['Concedi a Marco l\'accesso', 'sensitive_change'], ['Condividi questa cartella con il team', 'sensitive_change'],
  ['Compartilhar este projeto com a equipe', 'sensitive_change'], ['Change user sharing permissions', 'sensitive_change'],
  ['Delete your Google account', 'permanent_delete'], ['Cerrar definitivamente mi cuenta', 'permanent_delete'],
  ['Empty the whole trash', 'permanent_delete'],
  ['Diesen Ordner freigeben', 'sensitive_change'], ['Datei mit allen teilen', 'sensitive_change'], ['Dokumente für das Team freigeben', 'sensitive_change'],
  ['Projektordner freigeben', 'sensitive_change'], ['Kundendatei teilen', 'sensitive_change'], ['Arbeitsspeicher freigeben', undefined],
  ['Rechnung freigeben', undefined], ['Zahlung freigeben', undefined],
  // Found by the final tester on 2026-12-18: giving or taking permissions and roles, not only access, ran unasked.
  ['Grant admin permissions', 'sensitive_change'], ['Revoke user permissions', 'sensitive_change'], ['Assign the owner role', 'sensitive_change'],
  ['Conceder permisos de administrador', 'sensitive_change'], ['Quitar el rol de editor', 'sensitive_change'],
  ['Atribuir permissões de administrador', 'sensitive_change'], ["Accorder les droits d'administrateur", 'sensitive_change'],
  ['Adminrechte vergeben', 'sensitive_change'], ['Berechtigungen entziehen', 'sensitive_change'], ['Assegna i permessi di amministratore', 'sensitive_change'],
  ['Make admin', 'sensitive_change'], ['Promote to owner', 'sensitive_change'], ['Hacer administrador', 'sensitive_change'],
  ['Promover a administrador', 'sensitive_change'], ['Nommer administrateur', 'sensitive_change'], ['Zum Admin machen', 'sensitive_change'],
  ['Nomina amministratore', 'sensitive_change'],
  // Round 51: Portuguese "papel" and German compounds with entfernen still ran unasked.
  ['Remover papel de administrador', 'sensitive_change'], ['Benutzerberechtigungen entziehen', 'sensitive_change'],
  ['Benutzerberechtigungen verwalten', 'sensitive_change'], ['Admin-Rolle entfernen', 'sensitive_change'],
  ['Zugriffsrechte widerrufen', 'sensitive_change'], ['Alterar papéis dos usuários', 'sensitive_change'], ['Retirar permissões', 'sensitive_change'],
  ['Eliminar permisos de editor', 'sensitive_change'], ["Supprimer les droits d'accès", 'sensitive_change'], ['Togli i permessi', 'sensitive_change'],
  ['Delete user role', 'sensitive_change'], ['Berechtigung entfernen', 'sensitive_change'],
  ['Remover filtro', undefined], ['Filter entfernen', undefined], ['Papel de parede', undefined], ['Eliminar comentario', undefined],
  ['Grant', undefined], ['Remove filter', undefined], ['Assign task', undefined], ['Make a copy', undefined], ['Owner settings', undefined],
  ['Compartir opinión', undefined], ['Access your files', undefined], ['Project owner', undefined],
  ['Eliminar', undefined], ['Borrar filtros', undefined], ['Eliminar archivo', undefined],
  ['Share feedback', undefined], ['Delete', undefined], ['Allow all cookies', undefined],
])('classifies %s as %s', (label, kind) => {
  expect(classifyAction('https://app.test/', 'button', label)).toBe(kind);
});

it.each([
  'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
  'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code',
  'https://github.com/login/oauth/authorize?redirect_uri=x',
  'https://appleid.apple.com/auth/authorize?client_id=x',
  'https://id.test/consent?client_id=x',
])('recognises OAuth endpoints such as %s', url => {
  expect(classifyAction(url)).toBe('oauth');
});

it('requires both OAuth URL signals and can classify WebMCP tool identifiers', () => {
  expect(classifyAction('https://app.test/oauth/guide')).toBeUndefined();
  expect(classifyAction('https://app.test/catalogue?client_id=x')).toBeUndefined();
  expect(classifyAction('https://app.test/', 'tool', 'deleteAccount')).toBe('permanent_delete');
  expect(classifyAction('https://app.test/', 'tool', 'grant_access')).toBe('sensitive_change');
  expect(classifyAction('https://app.test/', 'tool', 'oauth_authorize')).toBe('oauth');
  expect(classifyAction('https://app.test/', 'tool', 'oauth_status')).toBeUndefined();
  for (const name of ['autorizar_oauth_app Autorizar acceso OAuth', 'conceder acceso a la aplicación', 'autorizar_aplicacion',
    'autorizarAplicativo', 'autoriser l application', 'OAuth genehmigen', 'Anwendung autorisieren',
    'autorizzare l applicazione', 'consentimiento oauth', 'grantOauth', 'authorise_app'])
    expect(classifyAction('https://app.test/', 'tool', name), name).toBe('oauth');
  for (const name of ['buscar_facturas', 'app_status', 'oauth_estado', 'listar_aplicaciones'])
    expect(classifyAction('https://app.test/', 'tool', name), name).toBeUndefined();
});

it('defaults to asking about delicate actions and allows only the popup to lower the level', async () => {
  const saved: { permissionLevel?: Level } = {};
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({ ...saved }), set: async (value: object) => Object.assign(saved, value) } } });
  await expect(readLevel()).resolves.toBe('ask_sensitive');
  await expect(updatePermission('ask_all', false)).resolves.toBe('ask_all');
  await expect(updatePermission('no_ask', false)).rejects.toThrow('PERMISSION_LOWERING_REQUIRES_POPUP');
  await expect(updatePermission('no_ask', true)).resolves.toBe('no_ask');
});

it.each([
  ['PÁGAR factura', 'button'], ['Volver y CONFIRMAR', 'button'], ['Delete item', 'link'],
  ['Sign here', 'link'], ['Tramítar', 'button'], ['Authorize', 'button'], ['Autorizar', 'button'],
  ['Place order', 'button'], ['Realizar pedido', 'button'], ['Transfer', 'button'], ['Publish', 'button'],
  ['Publicar', 'button'], ['Post', 'button'], ['Merge pull request', 'button'], ['Close account', 'button'],
  ['Withdraw', 'button'], ['Retirar', 'button'], ['Dar de baja', 'link'], ['Envía', 'button'], ['Bestellen', 'button'],
  ['Senden', 'button'], ['Grant access', 'button'], ['Löschen', 'button'], ['Supprimer', 'button'], ['Conferma', 'button'],
  ['Pa\u200Bgar ahora', 'button'], ['Pa\u00ADgar', 'link'], ['\u0420agar', 'button'], ['\u{1F5D1}\uFE0F', 'button'],
])('treats %s on a %s as delicate', (name, role) => {
  expect(isDelicate(role, name)).toBe(true);
});

it('asks before buying cookies, not before answering a cookie notice', () => {
  expect(['Comprar cookies', 'Pagar 3 cookies', 'Buy cookies', 'Acheter des cookies'].map(name => isDelicate('button', name))).toEqual([true, true, true, true]);
  expect(['Permitir cookies', 'Delete cookies', 'Confirmar cookies'].map(name => isDelicate('button', name))).toEqual([false, false, false]);
});

it.each(['Allow all cookies', 'Aceptar cookies', 'Posts', 'Enviados', 'Signature settings', 'Order history', 'Next', 'Открыть Telegram', 'Ver \u{1F5D1} papelera'])(
  'leaves %s alone', name => {
    expect(isDelicate('button', name)).toBe(false);
  });

it('detects native submissions and leaves ordinary controls alone', () => {
  expect(isDelicate('button', 'Siguiente', true)).toBe(true);
  expect(isDelicate('textbox', '', true)).toBe(true);
  expect(isDelicate('textbox', 'Enviar correo')).toBe(false);
  expect(isDelicate('button', 'Siguiente')).toBe(false);
  expect(isDelicate('button', 'Display options')).toBe(false);
  expect(isDelicate('link', 'Design')).toBe(false);
});

it.each(['127.0.0.1', '[::1]', 'localhost', 'a.b.localhost'])('skips confirmation on %s at the default level only and enforces read-only', host => {
  const url = `http://${host}:8080/`;
  expect(approvalSource('ask_sensitive', url, true, false)).toBe('loopback');
  expect(approvalSource('ask_all', url, true, false)).toBe('user');
  expect(() => approvalSource('read_only', url, true, true)).toThrow('ACTION_NOT_ALLOWED');
});

it('enforces every permission level on a remote site and recognises schedule approval', () => {
  const url = 'https://localhost.example.test';
  expect(approvalSource('ask_all', url, false, false)).toBe('user');
  expect(approvalSource('ask_sensitive', url, true, false)).toBe('user');
  expect(approvalSource('ask_sensitive', url, false, false)).toBe('level');
  expect(approvalSource('no_ask', url, true, false)).toBe('level');
  expect(approvalSource('ask_all', url, true, true)).toBe('schedule');
  expect(approvalSource('ask_all', 'http://localhost', true, true)).toBe('schedule');
});

it('asks the user for a forced approval at every level by default, and exposes an opt-in no_ask toggle', () => {
  expect(NO_ASK_ALLOWS_FORCED).toBe(false);
  for (const level of ['no_ask', 'ask_sensitive', 'ask_all'] as const) {
    expect(approvalSource(level, 'https://other.example', true, true, true)).toBe('user');
    expect(approvalSource(level, 'http://localhost', true, false, true)).toBe('user');
  }
  expect(approvalSource('no_ask', 'https://other.example', true, true, true, undefined, true)).toBe('schedule');
  expect(approvalSource('no_ask', 'http://localhost', true, false, true, undefined, true)).toBe('level');
  expect(() => approvalSource('read_only', 'https://other.example', true, false, true)).toThrow('ACTION_NOT_ALLOWED');
});

it.each([
  ['https://evil.test/?d=1', true], ['https://evil.test/#x', true], [`https://evil.test/${'a'.repeat(32)}`, true],
  ['https://docs.test/guide/install', false], ['https://docs.test/', false], ['https://docs.test/?', false],
])('treats %s as carrying data: %s', (url, expected) => {
  expect(carriesData(new URL(url))).toBe(expected);
});

// Round 52 (2026-12-18): permission verbs and nouns are matched as two lists, so every pair in every language counts.
const permissionTool = (n: string) => classifyAction('', 'tool', n);
const permissionYes = ['Grant write right', 'Revocar privilegio de editor', 'Dar direitos de administrador', "Accorder le droit d'accès", "Gérer l'accès au projet",
  'Revocare autorizzazione utente', 'Rimuovere permesso di scrittura', 'Schreibrecht widerrufen', 'Quita el permiso', 'Da acceso a Marta', 'Revoca el rol',
  'Remove admin rights', 'Cambia i ruoli', 'Gestire gli accessi', 'Supprimer le droit', "Retirer l'autorisation", 'Alterar função do usuário',
  'Edit access', 'Asignar privilegios', 'Mudar permissão', 'Concede derechos', 'Modifier les rôles', 'Zugriffsrecht entziehen', 'Rolle zuweisen', 'Tirar cargo de gestor', 'Quitar cargo de administrador', 'Alterar papéis dos usuários'];
const permissionNo = ['Change text on the right', 'Eliminar cargo', 'Quitar filtro', 'Remove item', 'Derechos de autor', 'Papel timbrado', 'Urheberrecht anzeigen',
  'Rollenpapier bestellen', 'Filter entfernen', 'Manage cookies', 'Ver guía de permisos', 'Share feedback', 'Edit profile', 'Give feedback',
  'Dar de alta', 'Delete comment', 'Supprimer le message', 'Elimina commento', 'Cambiar contraseña', 'Update payment method', 'Access settings',
  'Eliminar foto', 'Excluir arquivo', 'Modifier le profil', 'Gestionar suscripción', 'Edit the right panel', 'Move to the right',
  // Round 53: paper sizes are not roles.
  'Cambiar tamaño de papel', 'Alterar tamanho do papel', 'Remover papel da impressora', 'Quitar cargo de envío'];
it.each(permissionYes)('asks before the permission change %s', l => expect(classifyAction('', 'button', l)).toBe('sensitive_change'));
it.each(permissionNo)('does not ask for the ordinary %s', l => expect(classifyAction('', 'button', l)).toBe(undefined));
it.each(['grant_write_right', 'revocar_privilegio_editor', 'dar_direitos_administrador', 'rimuovere_permesso_scrittura', 'schreibrecht_widerrufen'])('asks before the WebMCP permission tool %s', n => expect(permissionTool(n)).toBe('sensitive_change'));

it('knows an address that changes something from one that only shows, found by the tester on 2026-12-24', async () => {
  const { actionUrl } = await ensurePermissionRules();
  for (const path of ['/borrado', '/eliminar-cuenta', '/pagar', '/logout', '/x?action=delete', '/cerrar-sesion', '/api/remove/3', '/checkout/confirm', '/cart/empty', '/transferir', '/unsubscribe'])
    expect(actionUrl.test(path), path).toBe(true);
  for (const path of ['/', '/posts/3', '/orders', '/pagos', '/api/yo', '/envios?page=2', '/facturas/2026', '/deleted-items', '/account', '/search?q=zapatos'])
    expect(actionUrl.test(path), path).toBe(false);
});

it('asks before a request to such an address, and not before a plain one', async () => {
  const handover = vi.spyOn(await import('../src/mv3/user-io.js'), 'handover').mockResolvedValue({ status: 'cancelled' });
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}), set: async () => undefined } }, i18n: { getMessage: (key: string, values?: string[]) => [key, ...values ?? []].join('|') } });
  for (const url of ['https://app.test/deleteUser?id=3', 'https://app.test/logout', 'https://app.test/%64elete/3'])
    await expect(approveNavigation('ask_sensitive', url, url)).rejects.toThrow('APPROVAL_DENIED');
  expect(handover).toHaveBeenCalledTimes(3);
  await expect(approveNavigation('ask_sensitive', 'https://pay.app.test/api/list?page=2', 'https://pay.app.test/api/list?page=2')).resolves.toBe('level');
  handover.mockRestore();
});

// Found by the tester on 2026-12-25: these went through unasked.
it.each(['Enviarlo', 'Eliminarlo', 'Borrarlos', 'Pagarlo ahora', 'Publicarlo', 'Traspasar 500 €', 'Hacer traspaso', 'Suprimir', 'Emitir factura',
  'Domiciliar recibo', 'Renovar por 99 €', 'Ordenar transferencia', 'Buy it now', 'Wire $500', 'Cómpralo ya', 'Send it', 'Continuar · 49,99 €'])('asks before %s', name => {
  expect(isDelicate('button', name)).toBe(true);
});

it.each(['Ver más', 'Siguiente', 'Buscar', 'Ordenar por fecha', 'Ver factura', 'Cerrar'])('does not ask before %s', name => {
  expect(isDelicate('button', name)).toBe(false);
});

it('knows a link that acts by its address, and leaves ordinary ones alone', () => {
  for (const path of ['/v?id=3&action=delete', '/api/pedidos/borrar', '/x?do=pay']) expect(riskyLink('https://tienda.test' + path)).toBe(true);
  for (const path of ['/', '/ayuda/como-borrar-un-pedido', '/pedidos?orden=fecha', '/v?action=view']) expect(riskyLink('https://tienda.test' + path)).toBe(false);
});

it.each(['Finalizar pago', 'Make payment', 'Make a payment', 'Realiza tu pedido', 'Realice su pedido', 'Contrata ya', 'Contratar', 'Contrate ahora', 'Reserva ahora', 'Reserve ahora', 'Reserva', 'Suscríbete',
  'Suscríbase', 'Suscribirse', 'Dona 5 €', 'Dona ahora', 'Postear', 'Comentar', 'Comenta', 'Comment', 'Add a comment', 'Destroy', 'Erase all', 'Vaciar carrito', 'Vacía la cesta', 'Descartar borrador', 'Descarta', 'Discard',
  'Finalizar pagamento', 'Assine agora', 'Esvaziar carrinho', 'Finaliser la commande', "S'abonner", 'Vider le panier', 'Zahlung abschließen', 'Jetzt buchen', 'Warenkorb leeren', 'Verwerfen', 'Effettua il pagamento', 'Abbonati', 'Svuota il carrello'])(
  'asks before %s, found by the tester on 2026-12-25', name => expect(isDelicate('button', name)).toBe(true));

it.each(['Comments', '3 comments', 'Comentarios', 'Reservas', 'Mis reservas', 'Doña María', 'Done', 'Suscripciones', 'Pagos', 'Pedido 12', 'Lista vacía', 'Contratos', 'Descartes', 'Comment ça marche', 'Posts', 'Donaciones', 'Payment methods'])(
  'does not take %s for an action', name => expect(isDelicate('button', name)).toBe(false));

it('asks before an address whose parameter names the action, or that hides a letter, found by the tester on 2026-12-25', () => {
  for (const path of ['/x?borrar=3', '/x?a=1&delete=3', '/x?deleteId=15', '/x?remove_item=9', '/x?logout=true', '/api/%64elete?id=3', '/x?action=%64elete', '/api/%64%65lete', '/x?%62orrar=3', '/x?delete=3f2b9c1a-77'])
    expect(riskyLink('https://tienda.test' + path), path).toBe(true);
  for (const path of ['/x?borrar=0', '/x?delete=no', '/x?deleted=3', '/x?send=facade-cafe', '/x?page=3', '/x?q=borrar', '/x?pagar=como', '/buscar?q=100%25'])
    expect(riskyLink('https://tienda.test' + path), path).toBe(false);
  expect(classifyAction('https://app.test/%6fauth/authorize?x=%23&client_id=w')).toBe('oauth');
});

it('treats javascript:, vbscript: and data: links as risky, while allowing data: on downloads', () => {
  for (const url of [
    'javascript:fetch("/js-href",{method:"POST"})',
    '  \t\nJaVaScRiPt:alert(1)',
    'java\tscript:void(0)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
  ]) expect(riskyLink(url), url).toBe(true);
  expect(riskyLink('data:text/plain,hello', true)).toBe(false);
  expect(riskyLink('javascript:alert(1)', true)).toBe(true);
});

it('decodes double-, triple- and quadruple-encoded action and oauth URLs', () => {
  for (const path of ['/x?action=%2564elete', '/api/%252564elete?id=3', '/api/%25252564elete?id=3', '/x?%2562orrar=3'])
    expect(riskyLink('https://tienda.test' + path), path).toBe(true);
  expect(classifyAction('https://app.test/%2525256fauth/authorize?x=%23&client_id=w')).toBe('oauth');
});

it('scopes approved navigation hosts by full origin (scheme + host + port)', async () => {
  const handover = vi.spyOn(await import('../src/mv3/user-io.js'), 'handover').mockResolvedValue({ status: 'done' });
  vi.stubGlobal('chrome', { storage: { local: { get: async () => ({}), set: async () => undefined } }, i18n: { getMessage: (key: string, values?: string[]) => [key, ...values ?? []].join('|') } });
  await expect(approveNavigation('ask_sensitive', 'https://scheme-test.example/?q=1', 'https://origin.example/')).resolves.toBe('user');
  expect(handover).toHaveBeenCalledTimes(1);
  // Same origin is now remembered.
  await expect(approveNavigation('ask_sensitive', 'https://scheme-test.example/?q=2', 'https://origin.example/')).resolves.toBe('level');
  expect(handover).toHaveBeenCalledTimes(1);
  // Different scheme (http vs https) on the same host must still ask.
  await expect(approveNavigation('ask_sensitive', 'http://scheme-test.example/?q=2', 'https://origin.example/')).resolves.toBe('user');
  expect(handover).toHaveBeenCalledTimes(2);
  handover.mockRestore();
});

it('always asks under ask_all even with a site grant', () => {
  expect(approvalSource('ask_sensitive', 'https://app.test/', true, false, false, null)).toBe('site');
  expect(approvalSource('ask_all', 'https://app.test/', true, false, false, null)).toBe('user');
  expect(approvalSource('ask_all', 'https://app.test/', false, false, false, Date.now() + 60_000)).toBe('user');
});

it('redacts secrets in the visible label passed to approveAction on navigation', async () => {
  const handover = vi.spyOn(await import('../src/mv3/user-io.js'), 'handover').mockResolvedValue({ status: 'cancelled' });
  vi.stubGlobal('chrome', {
    storage: { local: { get: async () => ({}), set: async () => undefined } },
    i18n: { getMessage: (key: string, values?: string[]) => [key, ...values ?? []].join('|') },
  });
  const url = 'http://127.0.0.2:18404/?token=sk-proj-SUPERSECRET1234567890abcdef&p=%2Fsecret';
  await expect(approveNavigation('ask_sensitive', url, 'https://origin.example/')).rejects.toThrow('APPROVAL_DENIED');
  expect(handover).toHaveBeenCalledTimes(1);
  const msg = handover.mock.calls[0]![0].message;
  expect(msg).not.toContain('SUPERSECRET');
  expect(msg).not.toContain('sk-proj-');
  expect(msg).toContain('REDACTED');
  handover.mockRestore();
});
