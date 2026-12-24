import { pathToFileURL } from 'node:url';
import { estimateTextTokens } from './token-metrics.mjs';

export const budgets = {
  interactive: { baseline: 9139, target: 7500, compact: 3500 },
  strict_read: { baseline: 3882, target: 3200, compact: 1500 },
};

export function measureCatalog(result, profile) {
  if (!Array.isArray(result?.tools) || !result.tools.length) throw new Error('Empty or invalid tools/list');
  const names = new Set();
  for (const tool of result.tools) {
    if (typeof tool?.name !== 'string' || !tool.name.trim() || tool.inputSchema?.type !== 'object') {
      throw new Error('Invalid tool schema: ' + tool?.name);
    }
    if (names.has(tool.name)) throw new Error('Duplicate tool: ' + tool.name);
    names.add(tool.name);
  }
  // Measure the actual serialized result, excluding the variable JSON-RPC envelope.
  const { utf8Bytes, bpeEst: tokens } = estimateTextTokens(JSON.stringify(result));
  const budget = budgets[profile];
  const limit = Math.floor(budget.baseline * 1.05);
  return {
    toolCount: names.size, duplicateCount: 0, utf8Bytes, tokens, budget, limit,
    withinBaseline: tokens <= limit, withinTarget: tokens <= budget.target,
    withinCompactTarget: tokens <= budget.compact,
  };
}

export const initialize = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bench', version: '1.0.0' } },
};
export const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
export const listTools = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

export async function catalogReport() {
  const { createMcpServer } = await import('../../packages/cli-mcp/dist/mcp-server.js');
  const profiles = {}, compact = {};
  for (const [catalogMode, results] of [['normal', profiles], ['compact', compact]]) {
    for (const profile of Object.keys(budgets)) {
      const server = createMcpServer(profile, { execute: async () => { throw new Error('Unexpected tool call'); } });
      const start = { ...initialize, params: { ...initialize.params, catalogMode } };
      for (const request of [start, initialized, listTools]) {
        const reply = await server.handleLine(JSON.stringify(request));
        if (reply?.error) throw new Error(reply.error.message);
        if (request === listTools) results[profile] = measureCatalog(reply?.result, profile);
      }
    }
  }
  return { mode: 'baseline', marginPercent: 5, compactAvailable: true, profiles, compact };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await catalogReport();
  console.log(JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2));
  if (Object.values(report.profiles).some(profile => !profile.withinBaseline) ||
      Object.values(report.compact).some(profile => !profile.withinCompactTarget)) process.exitCode = 1;
}
