import { all, dataEval, errStr, isolatedWorld, listTabFrames, pageCall, parseUrl, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';

export const performanceFields = 'vitals:b,metrics:b,traceMs:n,listenMs:n,heap:b,cssCoverage:b';

function clean(raw: string): string {
  const u = parseUrl(raw);
  return !u ? '' : u.origin === 'null' ? u.protocol : u.protocol === 'blob:' ? 'blob:' + u.origin : u.origin + u.pathname.replace(/;[^/]*/g, '');
}

export async function readPageTimings(session: TabSession, limit = 10): Promise<{ frames: unknown[] }> {
  const frames = await listTabFrames(session, undefined, { order: 'timings' }), script = await pageScript(14);
  return {
    frames: await all(frames.map(async ({ frame, target }) => {
      try {
        return await dataEval(target, { expression: pageCall(script, 14, limit), contextId: await isolatedWorld(target, frame.id, 'browsen-timings') });
      } catch (e) { return { url: clean(frame.url), error: errStr(e) }; }
    })),
  };
}
