import { pathToFileURL } from 'node:url';
import { estimateTextTokens } from './token-metrics.mjs';

export const budgets = {
  interactive: { baseline: 9139, target: 7500, compact: 2200 },
  strict_read: { baseline: 3882, target: 3200, compact: 950 },
};

export function measureCatalog(result, profile, instructions = '') {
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
  const inst = typeof instructions === 'string' && instructions ? estimateTextTokens(instructions) : null;
  return {
    toolCount: names.size, duplicateCount: 0, utf8Bytes, tokens, budget, limit,
    withinBaseline: tokens <= limit, withinTarget: tokens <= budget.target,
    withinCompactTarget: tokens <= budget.compact,
    ...(inst ? {
      instructionsTokens: inst.bpeEst,
      instructionsBytes: inst.utf8Bytes,
      tokensWithInstructions: tokens + inst.bpeEst,
    } : {}),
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
  const profiles = {}, compact = {}, defaults = {};
  let instructions = { bpeEst: 0, utf8Bytes: 0, chars: 0 };
  for (const [catalogMode, results] of [['normal', profiles], ['compact', compact], ['default', defaults]]) {
    for (const profile of Object.keys(budgets)) {
      const server = createMcpServer(profile, { execute: async () => { throw new Error('Unexpected tool call'); } });
      const start = catalogMode === 'default'
        ? initialize
        : { ...initialize, params: { ...initialize.params, catalogMode } };
      let initInstructions = '';
      for (const request of [start, initialized, listTools]) {
        const reply = await server.handleLine(JSON.stringify(request));
        if (reply?.error) throw new Error(reply.error.message);
        if (request === start && typeof reply?.result?.instructions === 'string') {
          initInstructions = reply.result.instructions;
          const m = estimateTextTokens(initInstructions);
          instructions = { bpeEst: m.bpeEst, utf8Bytes: m.utf8Bytes, chars: m.chars };
        }
        if (request === listTools) results[profile] = measureCatalog(reply?.result, profile, initInstructions);
      }
    }
  }
  return { mode: 'baseline', marginPercent: 5, compactAvailable: true, defaultCompact: true, instructions, profiles, compact, default: defaults };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await catalogReport();
  console.log(JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2));
  if (Object.values(report.profiles).some(profile => !profile.withinBaseline) ||
      Object.values(report.compact).some(profile => !profile.withinCompactTarget) ||
      Object.values(report.default).some(profile => !profile.withinCompactTarget)) process.exitCode = 1;
}
