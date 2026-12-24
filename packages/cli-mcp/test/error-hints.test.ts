import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { argumentTip, errorHint } from '../src/error-hints.js';

// Codes an agent rarely meets, or that already say enough. Any other new code needs a hint in error-hints.ts.
// Testers kept finding bare codes one round at a time (2026-12-17), so this list must only shrink.
const WITHOUT_HINT = new Set([
  'ARGS_TOO_LARGE', 'BATCH_APPROVAL_REQUIRED', 'BITWARDEN_SESSION_FAILED', 'BW_FAILED',
  'BW_NOT_INSTALLED', 'CHECK_FAILED', 'CHOOSE_FAILED', 'COLLECT_FAILED', 'COLLECT_LIMIT', 'COLLECT_NOTHING', 'COLLECT_UNKNOWN',
  'CROSS_ORIGIN_CLIP_UNSUPPORTED', 'CROSS_ORIGIN_FORM_ACTION', 'ELEMENT_NOT_FOUND',
  'EXEC_FAILED', 'EXEC_TIMEOUT', 'EXPORT_FAILED', 'EXTENSION_DISCONNECTED', 'FIELD_LOOKUP_FAILED', 'FIELD_SENSITIVE',
  'FORM_NOT_FOUND', 'FRAME_GONE', 'HANDOVER_REQUIRED', 'INVALID_BATCH',
  'INVALID_BUTTON', 'INVALID_CAPTURE', 'INVALID_CHECKSUM', 'INVALID_COLLECT_ARGS', 'INVALID_DIALOG',
  'INVALID_FIELDS', 'INVALID_FIELD_RESULT', 'INVALID_FILES', 'INVALID_FIND', 'INVALID_FORMAT', 'INVALID_ITEMS_PATH',
  'INVALID_LOGIN_ARGS', 'INVALID_LOGIN_URL', 'INVALID_LOG_DAY', 'INVALID_LOG_IMAGE', 'INVALID_ORIGIN', 'INVALID_PATHS',
  'INVALID_PERMISSION_LEVEL', 'INVALID_RECIPE_ARGS', 'INVALID_RECIPE_ITEMS', 'INVALID_RECIPE_JOB',
  'INVALID_RECORD', 'INVALID_REQUEST', 'INVALID_SITE_POLICY', 'INVALID_STATE_BLOCKS', 'INVALID_STEPS',
  'INVALID_TABLE_RESULT', 'INVALID_TAB_RESULT', 'INVALID_TARGET', 'INVALID_WAIT_STATE', 'INVALID_WAIT_VALUE',
  'ISOLATED_WORLD_UNAVAILABLE', 'ITEM_NOT_FOUND', 'ITEM_VALUE_UNSAFE', 'LOGIN_ACTION_FAILED', 'LOGIN_IN_PROGRESS',
  'LOG_UNAVAILABLE', 'MESSAGE_TOO_LARGE', 'MISSING_OPTION', 'NOTIFICATIONS_BLOCKED', 'NO_FILES', 'PDF_INVALID',
  'PDF_SAVE_FAILED', 'PEER_DISCONNECTED', 'PERMISSION_LOWERING_REQUIRES_POPUP', 'PLAN_EMPTY', 'PLAN_EXTRA_ARGS', 'PLAN_LIMIT',
  'PLAN_TOO_LARGE', 'PLAN_UNKNOWN', 'PROBE_STOPPED', 'RECIPE_INVALID', 'RECIPE_JOB_LIMIT',
  'RECIPE_JOB_NOT_FOUND', 'RECIPE_JOB_SECRET_UNAVAILABLE', 'RECIPE_JOB_STORAGE_FAILED', 'RECIPE_ORIGIN_MISMATCH',
  'RECIPE_RUN_FAILED', 'RECIPE_SECRET_SCOPE_LIMIT', 'RECORDING_ENDED', 'RECORDING_INVALID', 'RECORDING_NOT_FOUND',
  'RECORDING_UNAVAILABLE', 'REDIRECT_BLOCKED', 'SCHEDULE_NOT_FOUND', 'SCHEDULE_SECRET_UNAVAILABLE',
  'SECRET_NOT_PERSISTABLE', 'SECRET_NOT_SCHEDULABLE', 'SELECT_REVERTED', 'SENSITIVE_FILL_FAILED',
  'SITE_POLICY_BUSY', 'TAB_CREATE_FAILED', 'TAB_PRIVACY_LIMIT', 'TAB_PRIVACY_UNAVAILABLE',
  'TOO_MANY_REQUESTS', 'UNKNOWN_TOOL', 'UNSUPPORTED_ACTION', 'UNSUPPORTED_ACT_KIND', 'UPLOAD_STAGING_UNAVAILABLE',
  'WRITE_QUEUE_OVERFLOW',
]);

function literalCodes(source: string): string[] {
  const codes = [...source.matchAll(/(?:fail|failWith|stepError|stopErr|err|new Error|reject|error:\s*)\(?\s*['"`]([A-Z][A-Z0-9_]{3,})['"`](?!\s*\+)/g)]
    .map(([, code]) => code!);
  const aliases = [...source.matchAll(/\b([\w$]+)\s*=\s*['"`]([A-Z][A-Z0-9_]{3,})['"`](?!\s*\+)/g)];
  for (const [, alias, suffix] of source.matchAll(/\b(?:fail|failWith|stepError|stopErr|err|new Error|reject)\(\s*([\w$]+)\s*(?:\+\s*['"`]([A-Z][A-Z0-9_]+)['"`])?\s*(?=[,)])/g)) {
    for (const [, name, code] of aliases) if (name === alias) codes.push(code! + (suffix ?? ''));
  }
  // These helpers construct complete codes from a prefix and a literal suffix.
  for (const [, helper, suffix] of source.matchAll(/\b(inv|optFail)\(\s*['"`]([A-Z][A-Z0-9_]+)['"`]/g)) {
    codes.push(`${helper === 'inv' ? 'INVALID_' : 'OPTION_'}${suffix}`);
  }
  return codes;
}

function sourceCodes(): Map<string, string> {
  const codes = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.ts')) {
        for (const code of literalCodes(readFileSync(path, 'utf8'))) codes.set(code, name);
      }
    }
  };
  for (const pkg of ['browser-extension', 'relay-bridge', 'cli-mcp', 'native-host', 'core-protocol']) walk(join(import.meta.dirname, '../..', pkg, 'src'));
  return codes;
}

describe('error hints', () => {
  it('scans complete error codes and expands the run-step helpers', () => {
    expect(literalCodes(`
      fail('REF_STALE'); failWith('REF_UNKNOWN'); stepError('NOT_VISIBLE');
      new Error('TAB_CLOSED'); reject('CANCELLED'); ({ error: 'ACTION_NOT_ALLOWED' });
      err('FORM_NOT_FOUND'); stopErr('DOWNLOAD_NEEDS_USER');
      const E = 'CHOOSE_FAILED'; stepError(E);
      const W = 'WEBMCP_'; err(W + 'TIMEOUT');
      const inv = k => fail('INVALID_' + k);
      const optFail = k => fail('OPTION_' + k);
      inv('MODIFIERS'); optFail('AMBIGUOUS');
    `)).toEqual([
      'REF_STALE', 'REF_UNKNOWN', 'NOT_VISIBLE', 'TAB_CLOSED', 'CANCELLED', 'ACTION_NOT_ALLOWED',
      'FORM_NOT_FOUND', 'DOWNLOAD_NEEDS_USER', 'CHOOSE_FAILED', 'WEBMCP_TIMEOUT',
      'INVALID_MODIFIERS', 'OPTION_AMBIGUOUS',
    ]);
  });

  it('gives every error code a hint unless it is listed as needing none', () => {
    const codes = sourceCodes();
    expect(codes.size).toBeGreaterThan(150);
    const bare = [...codes].filter(([code]) => !errorHint(code) && !WITHOUT_HINT.has(code)).map(([code, file]) => `${code} (${file})`);
    expect(bare).toEqual([]);
    expect([...WITHOUT_HINT].filter(code => errorHint(code) || !codes.has(code))).toEqual([]);
  });
});

// Found in the real phase on 2026-12-19: a pending approval card answered HANDOVER_IN_PROGRESS with no word about it.
it('tells the agent that a pending approval also blocks the tab', () => {
  expect(errorHint('HANDOVER_IN_PROGRESS')).toMatch(/approval card.*reads of the tab wait/);
});

// Found by the tester on 2026-12-24: a step that goes to "/facturas" got the advice about browser pages.
it('asks for the whole address when a step gives only its path', () => {
  const steps = [{ do: 'read' }, { do: 'goto', url: '/facturas' }, { do: 'goto', url: 'chrome://settings' }];
  expect(argumentTip('browsen_run', { steps }, 'steps.1.url: Invalid URL')).toContain('Pass the whole address');
  expect(argumentTip('browsen_run', { steps }, 'steps.2.url: Invalid URL')).toContain('Only http and https');
  expect(argumentTip('browsen_open', { url: '/a' }, 'url: Invalid URL')).toContain('Pass the whole address');
});
