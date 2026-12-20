let close = () => {};

export function registerBridgeClose(closer: () => void): void { close = closer; }

/** CLI cleanup must not load a bridge that the command never used. */
export function closeBridge(): void { close(); }
