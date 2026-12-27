const byId = (id) => document.getElementById(id);
const languageButton = byId('language');
const themeButton = byId('theme');
const compareButton = byId('compare');
const saveButton = byId('save');
const findings = byId('findings');
const translations = {
  es: {
    navLabel: "Principal",
    navDemo: "Demo",
    navInstall: "Instalar",
    heroNote: "Gratis y de código abierto. Se ejecuta en tu equipo.",
    installAction: "Instalar Browsen",
    sceneTitle: "Factura 00126",
    sceneDue: "Vence el 31 de diciembre",
    scenePay: "Pagar factura",
    sceneAsk: "El agente quiere pulsar «Pagar factura» en proveedor.example.",
    sceneAllow: "Permitir",
    sceneCancel: "Cancelar",
    sceneCaption: "Antes de un pago, Browsen se para y te pregunta.",
    pointsTitle: "Tú sigues al mando",
    point1Title: "Trabaja detrás",
    point1: "El agente usa sus propias pestañas, en un grupo plegado. No te quita la que estás mirando.",
    point2Title: "Pregunta lo delicado",
    point2: "Pagar, borrar o enviar necesita tu permiso. Tú eliges cuánto pregunta.",
    point3Title: "Lo apunta todo",
    point3: "Un registro en tu equipo guarda qué hizo, dónde y quién lo permitió.",
    demoTitle: "Un cierre de mes de ejemplo",
    installTitle: "Instalar en cuatro pasos",
    step1Title: "Descarga y prepara",
    step2Title: "Carga la extensión",
    step2: "Abre chrome://extensions, activa el modo de desarrollador y elige «Cargar descomprimida». Selecciona la carpeta packages/browser-extension/dist/chrome y copia el ID de 32 letras.",
    step3Title: "Une la extensión con tu equipo",
    step3: "Cambia ID por el que has copiado.",
    step4Title: "Conecta tu asistente",
    step4: "Este ejemplo usa Claude Code. También valen codex, cursor, opencode y otros.",
    recipe1: "Le dices a tu asistente: «Graba cómo descargo la factura del mes».",
    recipe2: "Haces la tarea una vez en la pestaña y pulsas Detener.",
    recipe3: "Otro día le pides: «Descarga la factura de noviembre», y repite los mismos pasos con ese mes.",
    navPrivacy: "Privacidad",
    themeLabel: "Cambiar tema",
    heroTitle: "Cuadra tus portales. Comprueba cada diferencia.",
    heroDescription: "Browsen permite que tu asistente de IA use tu navegador en sus propias pestañas, y en las tuyas solo si las compartes. Compara dos portales, comprueba el origen de cada resultado y conserva el control de las acciones sensibles.",
    tryExample: "Probar un ejemplo",
    trustTitle: "Licencia MIT",
    trustDescription: "La extensión y el resto de los paquetes tienen licencia MIT y pueden ejecutarse en local sin coste.",
    demoDescription: "Dos portales ficticios y un cierre de mes. Concilia por referencia e importe.",
    reference: "Referencia",
    amount: "Importe",
    reconcile: "Conciliar portales",
    recipeAction: "Ver cómo se guardan las recetas",
    privacyPolicy: "Política de privacidad",
    recipeTitle: "Cómo se guardan las recetas",
    recipeDescription: "La receta se guarda en tu equipo. Esta página es una demostración y no guarda nada.",
    close: "Cerrar",
    quickStartRequirements: "Necesitas Windows, macOS o Linux, Git y Node.js 24 LTS con npm. En macOS y Linux, también un compilador de C, como gcc.",
    quickStartSetup: "Guía completa y solución de problemas",
  },
  en: {
    navLabel: "Main navigation",
    navDemo: "Demo",
    navInstall: "Install",
    heroNote: "Free and open source. Runs on your computer.",
    installAction: "Install Browsen",
    sceneTitle: "Invoice 00126",
    sceneDue: "Due on December 31",
    scenePay: "Pay invoice",
    sceneAsk: "The agent wants to click “Pay invoice” on supplier.example.",
    sceneAllow: "Allow",
    sceneCancel: "Cancel",
    sceneCaption: "Before a payment, Browsen stops and asks you.",
    pointsTitle: "You stay in charge",
    point1Title: "Works in the background",
    point1: "The agent uses its own tabs, in a collapsed group. It never takes the one you are looking at.",
    point2Title: "Asks before it matters",
    point2: "Paying, deleting or sending needs your permission. You choose how often it asks.",
    point3Title: "Writes it all down",
    point3: "A log on your computer keeps what it did, where, and who allowed it.",
    demoTitle: "A sample month-end close",
    installTitle: "Install in four steps",
    step1Title: "Download and build",
    step2Title: "Load the extension",
    step2: "Open chrome://extensions, turn on Developer mode and choose Load unpacked. Select the folder packages/browser-extension/dist/chrome and copy the 32-letter ID.",
    step3Title: "Link the extension to your computer",
    step3: "Replace ID with the one you copied.",
    step4Title: "Connect your assistant",
    step4: "This example uses Claude Code. It also takes codex, cursor, opencode and others.",
    recipe1: "You tell your assistant: “Record how I download the monthly invoice”.",
    recipe2: "You do the task once in the tab and press Stop.",
    recipe3: "Another day you ask: “Download the November invoice”, and it repeats the same steps with that month.",
    navPrivacy: "Privacy",
    themeLabel: "Toggle theme",
    heroTitle: "Reconcile your portals. Check every difference.",
    heroDescription: "Browsen lets your AI assistant use your browser in its own tabs, and in yours only when you share them. Compare two portals, trace each finding to its source and stay in control of sensitive actions.",
    tryExample: "Try an example",
    trustTitle: "MIT license",
    trustDescription: "The extension and other packages are MIT-licensed and free to run locally.",
    demoDescription: "Two fictional portals, one month-end close. Reconcile by reference and amount.",
    reference: "Reference",
    amount: "Amount",
    reconcile: "Reconcile portals",
    recipeAction: "See how recipes are saved",
    privacyPolicy: "Privacy policy",
    recipeTitle: "How recipes are saved",
    recipeDescription: "The recipe stays on your computer. This page is a demonstration and saves nothing.",
    close: "Close",
    quickStartRequirements: "You need Windows, macOS or Linux, Git, and Node.js 24 LTS with npm. macOS and Linux also need a C compiler, such as gcc.",
    quickStartSetup: "Full guide and troubleshooting",
  },
};
const languageKey = 'browsen-language';
const themeKey = 'browsen-theme';
let english = false;
let activeFinding;

const text = (es, en) => english ? en : es;
const currency = (cents) => new Intl.NumberFormat(text('es-ES', 'en-IE'), {
  style: 'currency', currency: 'EUR',
}).format(cents / 100);

function groupRows(portal) {
  const groups = new Map();
  for (const row of byId(portal).rows) {
    const reference = row.cells[0].textContent;
    const group = groups.get(reference) ?? [];
    group.push(row);
    groups.set(reference, group);
  }
  return groups;
}

function reconcile() {
  const left = groupRows('portal-a');
  const right = groupRows('portal-b');
  const reports = [];
  let matched = 0;
  for (const reference of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(reference) ?? [];
    const b = right.get(reference) ?? [];
    const rows = [...a, ...b];
    if (a.length > 1 || b.length > 1) {
      const portal = a.length > 1 && b.length > 1 ? 'A + B' : a.length > 1 ? 'A' : 'B';
      reports.push({ rows, reference, kind: ['Duplicado', 'Duplicate'], detail: () => `Portal ${portal}` });
    } else if (!a.length || !b.length) {
      const portal = a.length ? 'B' : 'A';
      reports.push({ rows, reference, kind: ['Ausencia', 'Missing'], detail: () => text(`Falta en Portal ${portal}`, `Missing from Portal ${portal}`) });
    } else if (a[0].dataset.cents !== b[0].dataset.cents) {
      reports.push({ rows, reference, kind: ['Importe distinto', 'Amount mismatch'], detail: () => (
        `${currency(Number(a[0].dataset.cents))} / ${currency(Number(b[0].dataset.cents))}`
      ) });
    } else {
      matched += 1;
    }
  }
  return { reports, matched };
}

let result;
function highlight(report, moveFocus) {
  activeFinding = report;
  document.querySelectorAll('.evidence').forEach((row) => row.classList.remove('evidence'));
  for (const row of report.rows) row.classList.add('evidence');
  [...findings.querySelectorAll('button')].forEach((button, index) => {
    button.setAttribute('aria-pressed', String(result.reports[index] === report));
  });
  if (moveFocus) {
    report.rows[0].focus({ preventScroll: true });
    report.rows[0].scrollIntoView({ block: 'center' });
  }
}

function renderResult() {
  const { reports, matched } = result;
  byId('status').textContent = text(
    `${matched} coincidencia exacta · ${reports.length} incidencias`,
    `${matched} exact match · ${reports.length} issues`,
  );
  findings.replaceChildren(...reports.map((report) => {
    const item = document.createElement('li');
    const description = document.createElement('div');
    const heading = document.createElement('strong');
    heading.textContent = `${text(...report.kind)} · ${report.reference}`;
    const detail = document.createElement('span');
    detail.textContent = report.detail();
    description.append(heading, detail);
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text('Llévame a la prueba', 'Show me the evidence');
    button.setAttribute('aria-label', `${button.textContent} · ${heading.textContent}`);
    button.setAttribute('aria-pressed', String(activeFinding === report));
    button.addEventListener('click', () => highlight(report, true));
    item.append(description, button);
    return item;
  }));
  findings.hidden = false;
}

function initialLanguage() {
  const requested = new URLSearchParams(location.search).get('lang');
  if (requested === 'es' || requested === 'en') return requested;
  try {
    const saved = sessionStorage.getItem(languageKey);
    if (saved === 'es' || saved === 'en') return saved;
    return (navigator.languages ?? []).some(language => /^(?:es|ca|gl|eu)\b/i.test(language)) ? 'es' : 'en';
  } catch {
    return 'es';
  }
}

document.querySelectorAll('.steps pre').forEach((block) => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(block.textContent);
      button.textContent = text('Copiado', 'Copied');
    } catch {
      getSelection().selectAllChildren(block);
      button.textContent = text('Seleccionado', 'Selected');
    }
    setTimeout(() => { button.textContent = text('Copiar', 'Copy'); }, 2000);
  });
  block.after(button);
});

function setLanguage(language) {
  english = language === 'en';
  document.documentElement.lang = language;
  try {
    sessionStorage.setItem(languageKey, language);
  } catch {
    // Language switching still works when storage is unavailable.
  }
  languageButton.textContent = text('English', 'Español');
  languageButton.setAttribute('aria-label', languageButton.textContent);
  languageButton.lang = text('en', 'es');
  const copy = translations[language];
  byId('scene-site').textContent = text('proveedor.example', 'supplier.example');
  document.querySelectorAll('.copy').forEach((button) => { button.textContent = text('Copiar', 'Copy'); });
  document.querySelectorAll('[data-i18n]').forEach((element) => {
    element.textContent = copy[element.dataset.i18n];
  });
  document.querySelectorAll('[data-i18n-label]').forEach((element) => {
    element.setAttribute('aria-label', copy[element.dataset.i18nLabel]);
  });
  document.querySelectorAll('[data-privacy-link]').forEach((link) => {
    link.setAttribute('href', text('./privacy.html', './privacy-en.html'));
  });
  document.querySelectorAll('tr[data-cents]').forEach((row) => {
    row.cells[1].textContent = currency(Number(row.dataset.cents));
  });
  document.querySelector('.scene [data-cents]')?.replaceChildren(currency(21000));
  if (result) renderResult();
}

function bindClick(button, handler) {
  if (!button) return;
  button.addEventListener('click', handler);
  button.hidden = false;
}

if (languageButton) {
  setLanguage(initialLanguage());
  bindClick(languageButton, () => {
    const language = text('en', 'es');
    const url = new URL(location.href);
    url.searchParams.set('lang', language);
    history.replaceState(history.state, '', url);
    setLanguage(language);
  });
}

const root = document.documentElement;
try {
  const savedTheme = sessionStorage.getItem(themeKey);
  if (savedTheme === 'light' || savedTheme === 'dark') root.dataset.theme = savedTheme;
} catch {
  // The stylesheet follows the system theme when storage is unavailable.
}

bindClick(themeButton, () => {
  const dark = getComputedStyle(root).colorScheme === 'dark';
  const theme = dark ? 'light' : 'dark';
  root.dataset.theme = theme;
  try {
    sessionStorage.setItem(themeKey, theme);
  } catch {
    // Theme switching still works when storage is unavailable.
  }
});

bindClick(compareButton, () => {
  activeFinding = undefined;
  document.querySelectorAll('.evidence').forEach((row) => row.classList.remove('evidence'));
  result = reconcile();
  renderResult();
});
bindClick(saveButton, () => byId('save-dialog').showModal());
