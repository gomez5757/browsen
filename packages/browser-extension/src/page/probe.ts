export function hasLargeCanvas(): boolean {
  const vw = innerWidth || document.documentElement.clientWidth || 1;
  const vh = innerHeight || document.documentElement.clientHeight || 1;
  for (const canvas of document.querySelectorAll('canvas')) {
    const { width, height } = canvas.getBoundingClientRect();
    if (width >= 200 && height >= 150 && (width * height) / (vw * vh) >= 0.35) return true;
  }
  return false;
}

export function idleSample(): string | null {
  if (document.readyState !== 'complete') return null;
  const pending: Window[] = [window];
  let count = 0;
  while (pending.length) {
    const frame = pending.pop()!;
    try { count += frame.performance.getEntriesByType('resource').length; } catch { /* Cross-origin frame. */ }
    for (let i = 0; i < frame.length; i++) pending.push(frame.frames[i]!);
  }
  return window.performance.timeOrigin + ':' + count;
}
