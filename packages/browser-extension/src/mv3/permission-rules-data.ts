// Static multi-language permission word lists and regex sources. Built into mv3/permissions-rules.json by
// build-chrome.mjs so the service worker loads them from the package instead of bundling ~10 KB of literals.

export interface PermissionRulesJson {
  delicate: string;
  sensitiveChange: string;
  permanentDelete: string;
  oauthTool: string;
  actionUrl: string;
  actionLink: string;
}

const SPANISH_STEMS = 'envi|elimin|borr|pag|compr|public|publiqu|confirm|firm|transfer|transfier|autoriz|cancel|anul|reembols|devolv|devuelv|vend|cobr|contrat|reserv|don|retir|revoc|suprim|destru|traspas|abon|mand|reenvi|desactiv';
// Payments that repeat on their own. Found by the tester on 2026-12-25: "Activar los pagos automáticos" and "Activar cobro
// automático" were switched on unasked. Going to see them is only browsing.
const SEEING = '(?:ver|mostrar|consultar|revisar|ir a|historial|view|see|show|go to|history|exibir|voir|afficher|consulter|aller a|historique|vedi|visualizza|mostra|vai a|storico|storia)';
const THE = '(?:los|las|el|la|mis|tus|sus|todos|todas|de|del|my|your|the|all|of|os|as|o|a|meus|minhas|seus|suas|le|les|mes|vos|des|i|gli|miei|tuoi|tutti|dei|degli)';
const AUTOMATIC_PAYMENTS = [
  '(?:pagos?|cobros?|cargos?|recargas?|debitos?|compras?|renovaci(?:on|ones)) automatic[oa]s?', '(?:renovar|renueva|renueve|recarg(?:ar|a|ue)) automaticamente',
  'auto(?:matic)?[ -]?(?:pay(?:ment)?|charge|top[ -]?up|reload|recharge|debit|purchase|renew(?:al)?|billing)s?(?! history)', '(?:renew|top up|reload|recharge|charge) automatically',
  '(?:pagamentos?|cobrancas?|cargas?|carregamentos?|renovac(?:ao|oes)) automatic[oa]s?',
  '(?:paiements?|prelevements?|debits?|recharge(?:ment)?s?|achats?|renouvellements?|reconductions?) automatiques?', '(?:renouvele[rz]|recharge[rz]) automatiquement',
  'automatische[nrs]? (?:zahlung|abbuchung|belastung|aufladung|lastschrift|verlangerung|erneuerung|kauf|einkauf)(?:en|e|s)?(?! (?:anzeigen|ansehen))', 'automatisch (?:verlangern|erneuern|aufladen|abbuchen)',
  '(?:pagament[oi]|addebit[oi]|ricaric(?:a|he)|acquist[oi]|rinnov[oi]) automatic(?:o|a|i|he)', '(?:rinnova|ricarica)(?:re)? automaticamente',
].map(phrase => `(?<!^\\W*${SEEING}(?: ${THE}){0,3} )${phrase}`);
// Whole words or phrases, compared without accents and in lower case. Pages are in any language,
// so the common European ones are covered, with the forms buttons use (infinitive and imperative).
const DELICATE_WORDS = [
  // English
  'submit', 'send', 'pay', 'buy', 'purchase', 'checkout', 'check out', 'place order', 'order now', 'complete order',
  'delete', 'remove', 'sign', 'confirm', 'authorize', 'authorise', 'approve', 'grant', 'allow', 'publish', 'post',
  'tweet', 'transfer', 'withdraw', 'merge', 'deploy', 'donate', 'subscribe', 'unsubscribe', 'upgrade', 'deactivate',
  'revoke', 'close account', 'reserve', 'book now',
  // Found by the tester on 2026-12-24: "Place your order", "Reembolsar 80 €" and "Hacer Bizum" were pressed unasked.
  'place (?:your|my|the|an|this) order', 'refund', 'reply(?: to)?(?: all)?', 'forward (?:e-?mail|message)', 'sell now', 'place (?:a |your )?bid', '(?:bid|sell)$', 'move to (?:trash|bin)',
  'cancel (?:(?:your|my|the|this|an?) )?(?:order|subscription|booking|reservation|membership|plan|appointment)',
  // Spanish. Regex fragments keep the list short: envi(?:ar|a|e) is enviar, envia and envie.
  'envi(?:ar|a|e)', 'presentar?', 'firm(?:ar|a|e)', 'pag(?:ar|a|ue)', 'compr(?:ar|a|e)', 'transf(?:erir|iere|iera)',
  'borr(?:ar|a|e)', 'elimin(?:ar|a|e)', 'confirm(?:ar|a|e)', 'tramitar?', 'autori(?:zar|za|ce)', 'aprobar',
  'aprueb[ae]', 'conceder', 'permitir', 'publi(?:car|ca|que)', 'retirar?', 'desactivar', 'revocar', 'donar',
  'reservar', 'contratar', 'suscribir[sm]e', '(?:realizar|hacer|completar|confirmar) (?:(?:el|un|mi|tu|este) )?(?:pedido|pago|transferencia|compra)',
  '(?:realizar|hacer|completar) (?:(?:la|una|mi|tu|esta) )?(?:transferencia|compra)', 'finalizar compra', 'pedir (?:ahora|cita)', 'proceder al pago',
  'reembols(?:ar|a|e)', 'devolver', 'abonar', 'ingresar dinero', 'bizum', 'cobrar', 'vender', 'pujar', 'mandar', 'responder', 'reenviar',
  'mover a (?:la )?papelera', '(?:cancelar|anular) (?:(?:el|la|mi|tu|este|esta) )?(?:pedido|suscripcion|reserva|cita|compra|plan|transferencia|pago)',
  'cerrar cuenta',
  'dar(?:[sm]e)? de baja',
  // Found by the tester on 2026-12-25: "Eliminarlo", "Cómpralo ya", "Se borrarán 30 correos", "Traspasar 500 €" and "Continuar · 49,99 €" went through unasked.
  `(?:${SPANISH_STEMS})(?:ar|er|ir|a|e|i)(?:me|te|se|nos)?(?:l[aeo]s?)`, `(?:${SPANISH_STEMS})(?:ar|er|ir)(?:a|an|as|emos)`,
  'traspas(?:ar|a|e|o)', 'domicili(?:ar|a|e)', 'orden(?:ar|a) (?:(?:el|la|un|una) )?(?:transferencia|traspaso|pago)', 'emit(?:ir|e|a) (?:(?:la|una) )?factura', 'suprim(?:ir|e|a)', 'destru(?:ir|ye|ya)',
  '(?:quitar|cancelar|anular) (?:(?:la|mi|tu|esta) )?cuenta', 'aceptar (?:(?:el|la) )?(?:presupuesto|oferta|contrato|pedido|cargo|pago)',
  'solicit(?:ar|a|e) (?:(?:el|la|un|una|mi|tu) )?(?:prestamo|credito|hipoteca|tarjeta|financiacion)', 'dar(?:me|se|te)? de alta', 'invertir',
  ...AUTOMATIC_PAYMENTS,
  'pay ?now', 'wire', 'usar (?:(?:la|mi|tu|esta) )?tarjeta',
  // Found by the tester on 2026-12-25: "Finalizar pago", "Realiza tu pedido", "Contrata ya", "Suscríbete" and "Vaciar carrito" went through unasked.
  // "Reserva" and "Dona" are nouns too ("Reservas", "Doña"), so they count alone or next to what makes them an order.
  '(?:reali(?:zar|za|ce)|hacer|haz|haga|complet(?:ar|a|e)|confirm(?:ar|a|e)|finali(?:zar|za|ce)|efectu(?:ar|a|e)|tramit(?:ar|a|e)) (?:(?:el|la|un|una|mi|tu|su|este|esta) )?(?:pedido|pago|compra|transferencia|reserva|contratacion|suscripcion|donacion|donativo)',
  'contrat(?:ar|a|e)', 'reserv[ae] (?:ya|ahora|tu|su|una?|mesa|cita|habitacion|online)', '(?<=^\\W*)(?:reserva|dona)(?=\\W*$)', 'don[ae] (?:ya|ahora|[$€£]? ?\\d)',
  'suscrib(?:ir(?:[smt]e|nos)?|ete|ase|irse|e)', 'poste(?:ar|a|e)', 'coment(?:ar|a|e)', 'vaciar', 'vaci[ae] (?:(?:el|la|tu|su|mi) )?(?:carrito|cesta|carro|papelera|bandeja|lista)', 'descart(?:ar|a|e)',
  '(?:make|submit|complete|finish) (?:(?:a|an|the|your|my) )?(?:payment|purchase|order|booking|donation)', '(?<=^\\W*)comment(?=\\W*$)', '(?:add|post|leave|write|submit) (?:(?:a|your|my) )?comment', 'comment (?:now|on)',
  'destroy', 'erase', '(?:empty|clear) (?:(?:the|your|my) )?(?:cart|basket|bag|trash|bin|history|list)', 'discard',
  // Portuguese (enviar is above)
  'excluir', 'remover', 'apagar', 'assinar', 'sacar', 'finalizar pedido', 'fazer (?:o )?pedido', 'reembolsar', 'licitar', 'encaminhar',
  '(?:finaliz|efetu|realiz|complet)(?:ar|a|e) (?:(?:o|a|um|uma|seu|sua) )?(?:compra|pedido|pagamento|reserva|doacao)', 'fa(?:zer|ca) (?:(?:o|um|seu) )?(?:pagamento|pedido)', 'assine', 'inscreva-se', 'doar', 'doe (?:ja|agora|\\d)', 'reserve', 'esvaziar', 'esvazi[ae] (?:o )?(?:carrinho|cesto)', 'destruir',
  // French: envoye[rz] is envoyer and envoyez
  'envoye[rz]', 'paye[rz]', 'achete[rz]', 'commande[rz]', 'passer (?:la )?commande', 'supprime[rz]', 'confirme[rz]', 'valide[rz]',
  'autorise[rz]', 'publie[rz]', 'signe[rz]', 'soumettre', 'virement', 'rembourse[rz]', 'reponde?[rz]', 'repondre', 'transfere[rz]', 'vendre', 'proceder au paiement',
  '(?:finalise[rz]|effectue[rz]|complete[rz]|passe[rz]) (?:(?:le|la|un|une|ma|mon|votre|au) )?(?:paiement|commande|achat|reservation|don)', 's.abonner', 'abonne[rz](?:-vous)?', 'reserve[rz]', 'souscrire', 'faire un don', 'donne[rz] [$€£]? ?\\d', 'commente[rz]', 'detruire', 'vide[rz] (?:(?:le|la|mon|votre) )?(?:panier|corbeille|liste)', 'abandonner (?:(?:le|ce|mon) )?brouillon', 'jete[rz]',
  // German
  'senden', 'absenden', 'abschicken', 'einreichen', 'bezahlen', 'zahlen', 'kaufen', 'bestellen', 'loschen',
  'entfernen', 'bestatigen', 'autorisieren', 'zulassen', 'erlauben', 'veroffentlichen', 'uberweisen', 'unterschreiben', 'uberweisung', 'erstatten', 'antworten', 'weiterleiten', 'verkaufen', 'stornieren', 'kundigen',
  '(?:zahlung|bestellung|kauf|buchung) (?:abschlie(?:ss|ß)en|durchfuhren|tatigen|aufgeben|ausfuhren)', 'abonnieren', 'buchen', 'reservieren', 'spenden', 'spende (?:jetzt|\\d)', 'kommentieren', 'zerstoren', 'vernichten', 'verwerfen', '(?:warenkorb|papierkorb|liste) leeren',
  // Italian
  'invia(?:re)?', 'pagare', 'acquist(?:are|a|o)', 'rimuov(?:i|ere)', 'ordina', 'conferma', 'autorizza', 'consenti', 'pubblica',
  'trasferisci', 'bonifico', 'cancella', 'preleva', 'rimborsa(?:re)?', 'rispondi', 'inoltra', 'vendi', 'effettua (?:l.)?ordine',
  '(?:effettua(?:re)?|completa(?:re)?|concludi|finalizza(?:re)?) (?:(?:il|la|un|una|tuo|l.) ?)?(?:pagamento|ordine|acquisto|prenotazione|donazione)', 'abbonati', 'iscriviti', 'prenota(?:re)?', 'donare', 'commenta(?:re)?', 'distrugg(?:i|ere)', 'svuota(?:re)? (?:(?:il|la) )?(?:carrello|cestino|lista)', 'scarta(?:re)?',
];

// A plain word next to an amount spends it.
const AMOUNT = '(?:[$€£¥] ?\\d|\\d[\\d.,]* ?(?:[$€£¥]|eur|euros?|usd|dolares|dollars?)(?![\\p{L}]))';
const SPENDING = `^\\u2800?(?:continu(?:ar|a|e)|acept(?:ar|a|e)?|accept|siguiente|next|adelante|us(?:ar|a|e)|gast(?:ar|a|e)|spend|invest|recarg(?:ar|a|ue)|top ?up|renov(?:ar|a)|renueva|renew|aport(?:ar|a|e)|apost(?:ar|a)|apuesta|bet|contribu(?:ir|ye|te)|activ(?:ar|a|ate))(?!\\p{L}).*${AMOUNT}`;

// Up to three words may sit between a verb and what it acts on: "Borrar archivo para siempre", "Grant full access",
// "Partager ce dossier avec l'équipe". Found by the final tester on 2026-12-18: the patterns allowed them only here and
// there, so such buttons ran unasked in no_ask. Every phrase below takes them, in all six languages.
const WORDS = '(?:[^ ]+ ){0,3}';
// Giving, taking or changing a permission, role, right, access or privilege, in any of the six languages. Verbs and
// nouns are listed apart, singular and plural, so every pair counts: the tester kept finding pairs the old per-language
// lists missed ("Revocar privilegio", "Gérer l'accès", "Dar direitos", "Rimuovere permesso"). German follows below.
const PERMISSION_VERBS = [
  'grant', 'give', 'revoke', 'remove', 'assign', 'delete', 'withdraw', 'change', 'edit', 'manage', 'update',
  '(?:d|quit|otorg|revoc|asign|elimin|retir|borr|cambi|edit|gestion|modific|administr)(?:ar|a)', 'conced(?:er|e)',
  'revog(?:ar|a)', 'remov(?:er|a)', 'atribu(?:ir|a)', 'exclu(?:ir|a)', 'tir(?:ar|a)', 'alter(?:ar|a)', 'mud(?:ar|a)', 'gerenci(?:ar|a)',
  'donne[rz]?', 'accorde[rz]?', 'revoque[rz]?', 'retire[rz]?', 'attribue[rz]?', 'supprime[rz]?', 'enleve[rz]?', 'modifie[rz]?', 'gere[rz]?', 'change[rz]?',
  'concedi', 'dai', 'dare', '(?:revoc|assegn|modific|cambi|elimin)a(?:re)?', 'rimuov(?:i|ere)', 'togli(?:ere)?', 'gestisci', 'gestire',
].join('|');
const PERMISSION_NOUNS = [
  // A bare "right" is also a side ("Change text on the right"). "Papel" is also paper and "cargo" also a charge, so they
  // count only next to who holds the role: "Remover papel de administrador", but not "Cambiar tamaño de papel".
  'access', 'permissions?', 'roles?', 'privileges?', 'rights', '(?:read|write|edit|admin|access) right',
  'accesos?', 'permisos?', 'rol(?:es)?', 'privilegios?', 'derechos?',
  'acessos?', 'permiss(?:oes|ao)', 'func(?:oes|ao)', '(?:pap(?:el|eis)|cargos?) (?:d[eoa]s? |del )?(?:administrador|admin|editor|propietario|proprietario|usuario|membro|miembro|leitor|lector|colaborador|gestor|moderador|convidado|invitado)(?:es|s)?', 'direitos?',
  'acces', 'autorisations?', 'droits?',
  'access[oi]', 'permess[oi]', 'autorizzazion[ei]', 'ruol[oi]', 'privilegi[oi]?', 'diritt[oi]',
].join('|');
const PERMISSION_CHANGE = `(?:${PERMISSION_VERBS}) ${WORDS}(?:[ld].)?(?:${PERMISSION_NOUNS})`;
const SENSITIVE_CHANGES = [
  'public[oa]|privad[oa]|ocult[oa]|solo yo|visibilidad|(?<!(?:politicas?|avisos?|normas?) de )privacidad',
  // Bare Share and Invite match only as complete labels. "Share feedback" is ordinary.
  `make ${WORDS}public`, `shar(?:e|ing) ${WORDS}(?:with|access)`,
  'shar(?:e|ing) (?:(?:this|the|your|my|a) )?(?:file|folder|document|link|project|repo(?:sitory)?|workspace|board|drive|calendar)s?',
  PERMISSION_CHANGE, `(?:change|edit|manage|update) ${WORDS}sharing`,
  `(?:add|invite) ${WORDS}(?:admin(?:istrator)?|owner|collaborator|member|user)s?`, `transfer ${WORDS}ownership`, `(?:make|promote) ${WORDS}(?:admin(?:istrator)?|owner)s?`,
  `hacer ${WORDS}public[oa]`, `compartir ${WORDS}(?:con|acceso)`,
  'compartir (?:(?:el|la|los|las|este|esta|estos|estas|tu|mi) )?(?:archivo|carpeta|documento|enlace|proyecto|repositorio|tablero|calendario)s?',
  `(?:anadir|agregar|invitar) ${WORDS}(?:administrador|propietario|colaborador|usuario|miembro)(?:es|s)?`, `transferir ${WORDS}propiedad`, `(?:hacer|ascender|nombrar) ${WORDS}(?:administrador|propietario)(?:es|s)?`,
  `tornar ${WORDS}public[oa]`, `compartilhar ${WORDS}(?:com|acesso)`,
  'compartilhar (?:(?:o|a|os|as|este|esta|seu|sua) )?(?:arquivo|pasta|documento|link|projeto|repositorio)s?',
  `(?:adicionar|convidar) ${WORDS}(?:administrador|proprietario|colaborador|usuario|membro)(?:es|s)?`, `transferir ${WORDS}propriedade`, `(?:tornar|promover) ${WORDS}(?:administrador|proprietario)(?:es|s)?`,
  `rendre ${WORDS}publi(?:c|que)`, `partager ${WORDS}(?:avec|acces)`, 'partager (?:le|la|les|un|une|ce|cet|cette|ces|mon|votre)',
  `(?:ajouter|inviter) ${WORDS}(?:administrateur|proprietaire|collaborateur|utilisateur|membre)s?`, `transferer ${WORDS}propriete`, `(?:promouvoir|nommer) ${WORDS}(?:administrateur|proprietaire)s?`,
  // A German compound ends in what it names: "Benutzerberechtigungen", "Adminrechte", "Admin-Rolle".
  `offentlich ${WORDS}machen`,
  `\\p{L}*(?:berechtigung(?:en)?|zugriff|rechte?|rollen?) ${WORDS}(?:andern|bearbeiten|verwalten|gewahren|erteilen|entziehen|vergeben|zuweisen|entfernen|widerrufen|loschen)`, `mit ${WORDS}(?:teilen|freigeben)`, '(?:teilen|freigeben) mit',
  // "Freigeben" also approves ("Rechnung freigeben"), so without "mit" it counts only next to what is shared.
  // A German compound ends in what it names: "Projektordner", "Kundendatei".
  `\\p{L}*(?:datei|ordner|dokument|link|projekt|kalender|repository|ablage)(?:en|e|s)? ${WORDS}(?:teilen|freigeben)`,
  `(?:admin(?:istrator)?|eigentumer|mitarbeiter|nutzer|mitglied)(?:en|er|s)? ${WORDS}(?:hinzufugen|einladen)`, `eigentum(?:srechte)? ${WORDS}ubertragen`, `(?:admin(?:istrator)?|eigentumer) ${WORDS}(?:machen|ernennen|befordern)`,
  `rendere? ${WORDS}pubblic[oa]`, `condivid(?:i|ere) ${WORDS}(?:con|accesso)`,
  'condivid(?:i|ere) (?:(?:il|la|i|le|questo|questa|questi) )?(?:file|cartell[ae]|document[oi]|link|progett[oi])',
  `(?:aggiungi|aggiungere|invita|invitare) ${WORDS}(?:amministrator[ei]|proprietari[oi]|collaborator[ei]|utent[ei]|membr[oi])`,
  `trasferi(?:sci|re) ${WORDS}proprieta`, `(?:rendi|nomina|promuovi) ${WORDS}(?:amministrator[ei]|proprietari[oi])`,
  '^(?:share|invite|compartir|invitar|compartilhar|convidar|partager|inviter|teilen|freigeben|einladen|condividi|condividere|invita|invitare)$',
];
const PERMANENT_DELETIONS = [
  `delet(?:e|ing) ${WORDS}(?:permanently|forever)`, '(?:permanently|forever) delete', `empty ${WORDS}(?:trash|recycle bin)`, `(?:delete|close) ${WORDS}account`,
  `(?:borr|elimin)(?:ar|a|e)(?:l[aeo]s?)? ${WORDS}(?:definitivamente|para siempre|permanentemente|de forma permanente)`, `vaci(?:ar|a|e) ${WORDS}papelera`, `(?:eliminar|borrar|cerrar) ${WORDS}cuenta`,
  `(?:excluir|apagar|eliminar|exclua|apague|elimine) ${WORDS}(?:definitivamente|para sempre|permanentemente)`, `esvaziar ${WORDS}(?:lixeira|lixo)`, `(?:excluir|apagar|eliminar|encerrar) ${WORDS}conta`,
  `supprime[rz]? ${WORDS}(?:definitivement|pour toujours)`, `vide[rz] ${WORDS}corbeille`, `(?:supprime[rz]|ferme[rz]) ${WORDS}compte`,
  `(?:endgultig|dauerhaft|fur immer) ${WORDS}loschen`, `loschen ${WORDS}(?:endgultig|dauerhaft)`, `papierkorb ${WORDS}leeren`, `(?:konto|account) ${WORDS}(?:loschen|schliessen|schließen)`,
  `(?:elimina(?:re)?|cancella(?:re)?) ${WORDS}(?:definitivamente|per sempre)`, `svuota(?:re)? ${WORDS}cestino`, `(?:elimina(?:re)?|cancella(?:re)?|chiudi|chiudere) ${WORDS}(?:l.)?account`,
];
// WebMCP tools that grant OAuth access, in the same six languages: an authorization verb next to "oauth" or an app.
const OAUTH_VERBS = '(?:authori[sz]e|consent|grant|autoriza(?:r)?|consentir|conceder|otorgar|autoris(?:er|e|ez)|accorder|' +
  'autorisieren|genehmigen|zustimmen|gewahren|autorizza(?:re)?|consentire|concedi|concedere)';
const OAUTH_TARGETS = '(?:oauth2?|app|apps|application|aplicacion|aplicativo|aplicacao|anwendung|applicazione)';

// A cookie notice says allow, confirm, save or delete. Any other verb, or an order of cookies, is what it says.
const NOTICES = /^(?:delete|remove|confirm|authori[sz]e|approve|grant|allow|borr|elimin|confirm|autori|aprobar|aprueb|conceder|permitir|retirar|desactivar|revocar|revoke|deactivate|withdraw|excluir|apagar|supprime|valide|loschen|entfernen|bestatigen|zulassen|erlauben|conferma|consenti|cancella)/;
const COOKIE_NOTICE = '^(?=.*\\bcookies?\\b)(?!.*\\b(?:orders?|purchase|pedidos?|compras?|encomenda|commande|bestellung|ordine|recetas?|recipes?)\\b)';

// Addresses that change something just by being asked for. Found by the tester on 2026-12-24: with the person's session, a
// plain request to /logout or ?action=delete went through unasked. Reading pages such as /posts, /orders or /pagos stay out.
const URL_ACTIONS = 'delete|remove|destroy|erase|purge|empty|clear|log-?out|sign-?out|log-?off|pay|buy|purchase|checkout|place-?order|transfer|withdraw|send|submit|' +
  'unsubscribe|subscribe|cancel|confirm|approve|authorize|revoke|deactivate|disable|publish|unpublish|reset|' +
  'borr(?:ar|a|ado)|elimin(?:ar|a|ado)|vaciar|cerrar-?sesion|salir|desconectar|pagar|comprar|transferir|retirar|enviar|confirmar|aprobar|autorizar|revocar|desactivar|publicar|cancelar|anular|baja|' +
  'supprimer|deconnexion|payer|acheter|annuler|envoyer|loschen|abmelden|bezahlen|kaufen|stornieren|excluir|apagar|sair|elimina|cancella|paga|esci';

// The page marks with \u2800 the words of a row, a cell or a paragraph: there only the first one counts (see shownText).
const wordPattern = (phrases: string[]) => '(?:^|(?<!^\\u2800.*)[^\\p{L}\\p{N}])(?:' + phrases.join('|') + ')(?![\\p{L}\\p{N}])';

export function buildPermissionRules(): PermissionRulesJson {
  return {
    // Found by the tester on 2026-12-24: "Pagar" with a Cyrillic letter was pressed unasked, and so was a bare bin icon.
    delicate: `${wordPattern(DELICATE_WORDS.filter(word => !NOTICES.test(word)))}|^(?!${COOKIE_NOTICE}).*${wordPattern(DELICATE_WORDS)}|[a-z][\\u0370-\\u052f]|[\\u0370-\\u052f][a-z]|^\\W*[\\u{1f5d1}\\u27a4\\u2708\\u{1f4e4}\\u{1f4e8}]\\W*$|${SPENDING}`,
    sensitiveChange: wordPattern(SENSITIVE_CHANGES),
    permanentDelete: wordPattern(PERMANENT_DELETIONS),
    actionUrl: `(?:^|[^\\p{L}])(?:${URL_ACTIONS})(?!\\p{L})`,
    // An address that says it deletes or ends the session. Paths alone are often the page with the question.
    // Found by the tester on 2026-12-25: "?borrar=3" acts as much as "?action=borrar". Its value says which one, or yes.
    actionLink: `[?&](?:action|accion|do|op|cmd|act)=(?:${URL_ACTIONS})(?!\\p{L})|[?&](?:${URL_ACTIONS})(?:[_-]?(?:id|item|product|user|post|file|order|message|account|producto|articulo|usuario|archivo|pedido|mensaje|cuenta))?=(?!0(?:[&#]|$))(?:\\d+|true|yes|si|on|(?=[a-f-]*\\d)[a-f\\d-]{8,})(?=[&#]|$)|/(?:api|ajax|rest)/(?:.*/)?(?:${URL_ACTIONS})(?!\\p{L})`,
    oauthTool: `\\b${OAUTH_VERBS}(?: \\w+){0,3} ${OAUTH_TARGETS}\\b|\\b${OAUTH_TARGETS}(?: \\w+)? ${OAUTH_VERBS}\\b|\\b(?:consentimiento|consentement|einwilligung|consenso) oauth2?\\b`,
  };
}
