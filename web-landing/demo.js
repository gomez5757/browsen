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
    navOpenSource: "Licencia",
    navPrivacy: "Privacidad",
    themeLabel: "Cambiar tema",
    heroTitle: "Cuadra tus portales. Comprueba cada diferencia.",
    heroDescription: "Browsen permite que tu asistente de IA trabaje con las pestañas que eliges. Compara dos portales, comprueba el origen de cada resultado y conserva el control de las acciones sensibles.",
    tryExample: "Probar este caso",
    trustTitle: "Licencia MIT",
    trustDescription: "La extensión y el resto de los paquetes tienen licencia MIT y pueden ejecutarse en local sin coste. El acceso al código está limitado mientras el repositorio sea privado.",
    demoDescription: "Dos portales ficticios y un cierre de mes. Concilia por referencia e importe.",
    reference: "Referencia",
    amount: "Importe",
    reconcile: "Conciliar portales",
    recipeAction: "Ver cómo se guardan las recetas",
    benchmarks: "Pruebas de rendimiento",
    acceptanceTargets: "Objetivos de aceptación",
    acceptanceDescription: "15 de 15 casos con resultados correctos. Cero referencias alteradas y cero conciliaciones falsas con tablas parciales.",
    benchmarkResults: "Resultados",
    benchmarkDescription: "Sin resultados publicados. El ahorro de tokens se mide entre tareas completadas con resultados equivalentes.",
    privacyPolicy: "Política de privacidad",
    recipeTitle: "Cómo se guardan las recetas",
    recipeDescription: "En Browsen puedes guardar pares de portales, reglas de comparación y recetas locales en tu equipo sin suscripciones de pago. Este ejemplo de página usa datos ficticios y no guarda nada.",
    close: "Cerrar",
    quickStart: "Inicio rápido desde el código fuente",
    quickStartRequirements: "Necesitas Windows, Git, Node.js 24 LTS con npm y acceso al repositorio mientras sea privado.",
    quickStartSetup: "Completa la instalación de la extensión y el host nativo con la guía de Windows del README.",
  },
  en: {
    navLabel: "Main navigation",
    navDemo: "Demo",
    navOpenSource: "License",
    navPrivacy: "Privacy",
    themeLabel: "Toggle theme",
    heroTitle: "Reconcile your portals. Check every difference.",
    heroDescription: "Browsen lets your AI assistant work with the browser tabs you choose. Compare two portals, trace each finding to its source and stay in control of sensitive actions.",
    tryExample: "Try this example",
    trustTitle: "MIT license",
    trustDescription: "The extension and other packages are MIT-licensed and free to run locally. Access to the source is limited while the repository is private.",
    demoDescription: "Two fictional portals, one month-end close. Reconcile by reference and amount.",
    reference: "Reference",
    amount: "Amount",
    reconcile: "Reconcile portals",
    recipeAction: "See how recipes are saved",
    benchmarks: "Benchmarks",
    acceptanceTargets: "Acceptance targets",
    acceptanceDescription: "15 of 15 scenarios with correct results. Zero altered references and zero false matches on partial tables.",
    benchmarkResults: "Results",
    benchmarkDescription: "No published results. Token savings are measured across completed tasks with equivalent outcomes.",
    privacyPolicy: "Privacy policy",
    recipeTitle: "How recipes are saved",
    recipeDescription: "In Browsen you can save portal pairs, matching rules and reusable local recipes in your own folder without paid subscriptions. This page example uses fictional data and saves nothing.",
    close: "Close",
    quickStart: "Quick start from source",
    quickStartRequirements: "You need Windows, Git, Node.js 24 LTS with npm, and access to the repository while it is private.",
    quickStartSetup: "Follow the Windows walkthrough in the README to finish setting up the extension and native host.",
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
    return sessionStorage.getItem(languageKey) === 'en' ? 'en' : 'es';
  } catch {
    return 'es';
  }
}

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
