// Static service-worker lookup tables and regex sources. Built into mv3/sw-rules.json by build-chrome.mjs
// so the worker loads them from the extension package instead of bundling literals.

export interface SwRulesJson {
  roles: Record<string, number>;
  noiseFrame: string;
  secretCol: string;
  userCol: string;
  keys: Record<string, number>;
  modifiers: Record<string, number>;
  stepFlags: Record<string, number>;
  authHost: string;
  authPath: string;
  extraSecretKey: string;
  nativePicker: string;
  frameRole: string;
  metricNames: string[];
  cookieKeys: string[];
  traceCats: string[];
}

export function buildSwRules(): SwRulesJson {
  const roles: Record<string, number> = {};
  for (const [m, list] of [
    [1, 'button link listbox menuitemcheckbox tab'], [5, 'checkbox radio switch'], [7, 'textbox searchbox combobox spinbutton slider'],
    [9, 'option menuitem menuitemradio treeitem'], [16, 'navigation contentinfo complementary'], [32, 'table grid treegrid'],
    [64, 'cell columnheader rowheader'], [72, 'gridcell'], [128, 'generic none'], [256, 'image img'],
    [640, 'StaticText'], [1152, 'InlineTextBox'], [2048, 'heading'], [4224, 'LabelText'], [8320, 'RootWebArea'],
  ] as const) for (const r of list.split(' ')) roles[r] = m;

  return {
    roles,
    noiseFrame: '^https?://(?:googleads\\.g\\.doubleclick\\.net/pagead/ads(?:[?#]|$)|tpc\\.googlesyndication\\.com/safeframe/|www\\.googletagmanager\\.com/ns\\.html(?:[?#]|$)|connect\\.facebook\\.net/[^/?#]+/sdk\\.html(?:[?#]|$))',
    secretCol: '^(?:contrase[ñn]as?|passwords?|passwd|pin|cv[vc]2?|clave de acceso)$',
    userCol: '^(?:usuari[oa]|user|login|e-?mail|correo)',
    keys: {
      Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32,
      ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
      Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45, NumpadEnter: 13,
    },
    modifiers: { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, shift: 8 },
    stepFlags: {
      click: 317, choose: 317, check: 317, drag: 61, mouse: 61, fill: 605, select: 861, press: 477, type: 221, download: 445,
      goto: 6, back: 6, forward: 6, reload: 6, hover: 28, scroll: 28, read: 16, wait: 4, tree: 4, pdf: 136,
    },
    authHost: '^(?:auth|login|signin|sso|accounts?|id|idp)\\.',
    authPath: '(?:^|[/_.=-])(?:log-?in|sign-?in|logon|auth|oauth2?|sso|saml|2fa|mfa|otp|totp|verify|verification|challenge|password|captcha)(?:$|[/_.?=&-])',
    extraSecretKey: '(?:^|[_-])(?:session|csrf|xsrf|auth|jwt|cookie)$',
    nativePicker: '^(?:Date(?:Time)?|InputTime|ColorWell)$',
    frameRole: '^(?:iframe(?:presentational)?|RootWebArea)$',
    metricNames: 'JSHeapUsedSize,Nodes,LayoutCount,RecalcStyleCount,TaskDuration,ScriptDuration,LayoutDuration'.split(','),
    cookieKeys: 'name,domain,path,httpOnly,secure,sameSite,value,priority,sameParty,sourceScheme,sourcePort,partitionKey'.split(','),
    traceCats: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'toplevel'],
  };
}
