export interface Viewport {
  width: number;
  height: number;
}

export interface CanvasRect extends Viewport {
  x: number;
  y: number;
}

export function canvasFallback(viewport: Viewport, visibleCanvases: readonly CanvasRect[]) {
  const { width, height } = viewport;
  const area = width * height;
  if (!Number.isFinite(area) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || area === 0) {
    throw new Error('Invalid viewport');
  }
  const rectangles = visibleCanvases.flatMap((canvas) => {
    if (![canvas.x, canvas.y, canvas.width, canvas.height].every(Number.isFinite)) return [];
    const left = Math.max(0, canvas.x);
    const top = Math.max(0, canvas.y);
    const right = Math.min(width, canvas.x + canvas.width);
    const bottom = Math.min(height, canvas.y + canvas.height);
    return right > left && bottom > top ? [{ left, top, right, bottom }] : [];
  });
  const edges = [...new Set(rectangles.flatMap(({ left, right }) => [left, right]))].sort((a, b) => a - b);
  let covered = 0;
  // Merge overlapping vertical spans in each strip so stacked canvases count once.
  for (let index = 1; index < edges.length; index++) {
    const left = edges[index - 1]!;
    const right = edges[index]!;
    const spans = rectangles.filter((rect) => rect.left < right && rect.right > left).sort((a, b) => a.top - b.top);
    let bottom = 0;
    for (const span of spans) {
      covered += (right - left) * Math.max(0, span.bottom - Math.max(bottom, span.top));
      bottom = Math.max(bottom, span.bottom);
    }
  }

  const coverage = Math.min(1, covered / area);
  const dominant = coverage > 0.4;
  const marks = [];
  if (dominant) {
    for (let row = 0; row < 5; row++) {
      for (let column = 0; column < 5; column++) {
        marks.push({ label: `${'ABCDE'[row]}${column + 1}`, x: width * ((column + 0.5) / 5), y: height * ((row + 0.5) / 5) });
      }
    }
  }
  return { dominant, coverage, marks };
}

interface Clipboard {
  read(): Promise<string>;
  write(value: string): Promise<void>;
}

export function canvasClipboard(mode: 'protected' | 'interactive', clipboard: Clipboard) {
  const requireInteractive = () => {
    if (mode !== 'interactive') throw new Error('Global clipboard access requires explicit human handover');
  };
  return {
    async read() {
      requireInteractive();
      return clipboard.read();
    },
    async write(value: string) {
      requireInteractive();
      await clipboard.write(value);
    },
  };
}
