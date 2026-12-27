import { vi } from 'vitest';

// Tests read page scripts from their sources; the build reads the same functions into page/scripts.json.
vi.mock('../src/mv3/page-scripts.js', async () => {
  const scripts: Record<string, (...args: never[]) => unknown> = await import('../src/page/scripts.js');
  return { pageScript: async (name: string | number) => scripts[typeof name === 'number' ? 'toolOp' : name]!.toString() };
});

// Tests read permission rules from their source data; the build writes the same JSON to mv3/permissions-rules.json.
vi.mock('../src/mv3/permission-rules.js', async () => {
  const { buildPermissionRules } = await import('../src/mv3/permission-rules-data.js');
  const raw = buildPermissionRules();
  const compiled = {
    delicate: new RegExp(raw.delicate, 'u'),
    sensitiveChange: new RegExp(raw.sensitiveChange, 'u'),
    permanentDelete: new RegExp(raw.permanentDelete, 'u'),
    oauthTool: new RegExp(raw.oauthTool),
    actionUrl: new RegExp(raw.actionUrl, 'u'),
    actionLink: new RegExp(raw.actionLink, 'u'),
  };
  return {
    compilePermissionRules: () => compiled,
    ensurePermissionRules: async () => compiled,
    getPermissionRules: () => compiled,
  };
});
