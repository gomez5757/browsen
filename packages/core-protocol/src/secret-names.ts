// Field and label names whose values Browsen never reads back. Shared by the extension and the daemon.
export const SECRET_NAME_SOURCE =
  'contrase|password|passwd|clave|c[oó]digo (?:de )?(?:sms|verif|segur)|(?:sms|security|verification) code|token|secret|session ?id|tarjeta|cuenta|passport|pasaporte|routing|swift'
  + '|\\b(?:pwd|passw?|pin\\d*|cvv\\d*|cvc\\d*|t?otp|(?:credit|debit)?card(?:number|holder)?|iban|dni|nie|nif|ssn|card|bic|api[ _-]?key|authorization|cc-[\\w-]+|one-time-code)\\b';

// Provider keys recognisable by their prefix: OpenAI and Anthropic, GitHub, AWS, Stripe, Slack, Google and npm.
export const TOKEN_SOURCE = '\\b(?:sk-[\\w-]{8,}|gh[pousr]_\\w{30,}|github_pat_\\w{22,}|(?:AKIA|ASIA)[0-9A-Z]{16}'
  + '|[rs]k_(?:live|test)_\\w{10,}|xox[abposr]-[\\w-]{10,}|AIza[\\w-]{35}|npm_\\w{36})';
