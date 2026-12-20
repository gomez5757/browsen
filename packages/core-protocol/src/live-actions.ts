export const LIVE_ACTIONS = [
  'tabs.list', 'tabs.open', 'spaces.list', 'space.close', 'tab.close', 'tab.snapshot', 'tab.tree',
  'tab.read', 'tab.screenshot', 'tab.diagnostics', 'tab.timings', 'tab.tables', 'tab.fields', 'tab.state_blocks',
  'tab.fetch', 'tab.wait', 'tab.run', 'tab.act', 'tab.set_files', 'user.handover', 'download.watch',
  'tab.recipe_record', 'tab.collect', 'tab.accessibility', 'tab.webmcp_list', 'tab.webmcp_call',
  'tab.storage', 'tab.session_export', 'tab.session_import',
  'extension.reload', 'auth.silent_login', 'permissions.get', 'permissions.raise', 'permissions.schedule', 'permissions.batch',
  'notify.recipe',
] as const;
export type LiveActionName = typeof LIVE_ACTIONS[number];
