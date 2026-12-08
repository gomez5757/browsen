import { sanitizeOutput } from '../security/log-sanitizer.js';

export interface TraceFrame {
  timestamp: string;
  action: string;
  snapshot: string;
}

function sanitize(text: string, secrets: readonly string[]): string {
  return sanitizeOutput(text, secrets)
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"'`]+/gi, '[URL REDACTED]')
    .replace(/^.*\b(?:set[-_ ]?cookie|cookies?|storageState|authorization|otp|one[-_ ]time[-_ ]code)\b["']?\s*[:=].*$/gim,
      '[SENSITIVE FIELD REDACTED]');
}

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const html = (value: string) => value.replace(/[&<>"']/g, character => htmlEntities[character]!);

/** Capture only scrubbed text, with known secrets registered before recording. */
export class TimeTravelTrace {
  private readonly frames: TraceFrame[] = [];

  constructor(private readonly secrets: readonly string[] = []) {}

  record(frame: TraceFrame): void {
    this.frames.push({
      timestamp: sanitize(frame.timestamp, this.secrets),
      action: sanitize(frame.action, this.secrets),
      snapshot: sanitize(frame.snapshot, this.secrets),
    });
  }

  renderHtml(): string {
    const frames = this.frames.map((frame, index) =>
      `<details${index === 0 ? ' open' : ''}><summary>${index + 1}. ${html(frame.timestamp)} — ${html(frame.action)}</summary>` +
      `<pre>${html(frame.snapshot)}</pre></details>`).join('\n');
    return '<!doctype html>\n<html lang="en"><meta charset="utf-8">\n' +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">\n` +
      `<title>Browsen trace</title><body><h1>Browsen trace</h1>\n${frames}\n</body></html>\n`;
  }

  exportBugToRepro(): { markdown: string; playwrightTest: string } {
    const markdown = ['# Browsen bug reproduction', ...this.frames.map((frame, index) => {
      const text = `${frame.timestamp}\n${frame.action}\n${frame.snapshot}`;
      return `## Step ${index + 1}\n\n${text.split(/\r\n?|\n/).map(line => `    ${line}`).join('\n')}`;
    })].join('\n\n') + '\n';
    const playwrightTest = `import { expect, test } from '@playwright/test';

test.fixme('reproduce Browsen issue with a local fixture', async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:3000/repro');
    // Implement the steps from the accompanying Markdown with synthetic data.
    await expect(page.locator('body')).toBeVisible();
  } finally {
    await context.close();
  }
});
`;
    return { markdown, playwrightTest };
  }
}
