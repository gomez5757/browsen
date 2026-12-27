/**
 * Pure, dependency-free token estimation and MCP payload measurement utilities.
 */

const TOKEN_SCAN_RE =
  /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\r?\n|[ \t]?\p{L}+|[ \t]?\d+|[ \t]{2,}|[ \t]|[^\p{L}\d\s\\]+|\\|[\s\S]/gu;
const NON_ASCII_RE = /[^\x00-\x7F]/g;

/**
 * Estimates model text tokens using a calibrated BPE-like heuristic alongside naive chars/4.
 * Penalizes dense punctuation, JSON escapes, accents, and digit runs without external dependencies.
 */
export function estimateTextTokens(text) {
  const input = typeof text === 'string' ? text : String(text ?? '');
  if (!input) return { bpeEst: 0, naive: 0, chars: 0, utf8Bytes: 0 };

  const chars = input.length;
  const utf8Bytes = Buffer.byteLength(input, 'utf8');
  const naive = Math.ceil(utf8Bytes / 4);

  let sum = 0;
  for (const match of input.matchAll(TOKEN_SCAN_RE)) {
    const token = match[0];
    if (token.startsWith('\\') && token.length >= 2) {
      sum += 1;
    } else if (token === '\n' || token === '\r\n') {
      sum += 1;
    } else if (token === ' ' || token === '\t') {
      sum += 0.25;
    } else if (/^[ \t]{2,}$/.test(token)) {
      sum += Math.ceil(token.length / 4);
    } else if (/^[ \t]?\p{L}+$/u.test(token)) {
      const word = token[0] === ' ' || token[0] === '\t' ? token.slice(1) : token;
      const nonAscii = (word.match(NON_ASCII_RE) || []).length;
      sum += (word.length <= 5 ? 1 : Math.ceil(word.length / 4.3)) + (nonAscii ? Math.floor(nonAscii * 0.25) : 0);
    } else if (/^[ \t]?\d+$/.test(token)) {
      const digits = token[0] === ' ' || token[0] === '\t' ? token.slice(1) : token;
      sum += Math.ceil(digits.length / 3);
    } else if (token === '\\') {
      sum += 1;
    } else if (/^[^\p{L}\d\s\\]+$/u.test(token)) {
      sum += Math.max(1, Math.round(token.length * 0.4));
    } else {
      sum += 1;
    }
  }

  return { bpeEst: Math.max(1, Math.round(sum)), naive, chars, utf8Bytes };
}

function decodeWebpDimensions(buf) {
  if (buf.length < 16 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    if (chunkId === 'VP8X' && dataOffset + 10 <= buf.length) {
      const width = 1 + buf.readUIntLE(dataOffset + 4, 3);
      const height = 1 + buf.readUIntLE(dataOffset + 7, 3);
      return { width, height };
    }
    if (chunkId === 'VP8L' && dataOffset + 5 <= buf.length && buf[dataOffset] === 0x2f) {
      const bits = buf.readUInt32LE(dataOffset + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
    if (chunkId === 'VP8 ' && dataOffset + 10 <= buf.length) {
      const sig = buf.indexOf(Buffer.from([0x9d, 0x01, 0x2a]), dataOffset);
      if (sig >= dataOffset && sig + 7 <= buf.length) {
        const width = buf.readUInt16LE(sig + 3) & 0x3fff;
        const height = buf.readUInt16LE(sig + 5) & 0x3fff;
        return { width, height };
      }
    }
    if (chunkSize === 0 && offset + 8 >= buf.length) break;
    offset += 8 + chunkSize + (chunkSize & 1);
  }
  return null;
}

function decodeJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  while (pos < buf.length) {
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && pos + 7 <= buf.length) {
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      return { width, height };
    }
    if (segLen < 2) break;
    pos += segLen;
  }
  return null;
}

/**
 * Extracts { width, height } from PNG, WebP, or JPEG image buffers without image libraries.
 */
export function decodeImageDimensions(buffer, mimeType = '') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (buf.length < 16) return null;

  const isPng = mimeType === 'image/png' || (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG');
  if (isPng && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  const isWebp = mimeType === 'image/webp' || (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP');
  if (isWebp) return decodeWebpDimensions(buf);

  const isJpeg = mimeType === 'image/jpeg' || (buf[0] === 0xff && buf[1] === 0xd8);
  if (isJpeg) return decodeJpegDimensions(buf);

  return null;
}

/**
 * Estimates model vision tokens for an image rectangle using Anthropic-style area + OpenAI-style tile estimates.
 */
export function estimateImageTokens(width, height) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const maxSide = Math.max(w, h);
  const scale = maxSide > 1568 ? 1568 / maxSide : 1;
  const scaledWidth = Math.max(1, Math.round(w * scale));
  const scaledHeight = Math.max(1, Math.round(h * scale));
  const visionTokens = Math.ceil((scaledWidth * scaledHeight) / 750);
  const tileTokens = 85 + 170 * Math.ceil(scaledWidth / 512) * Math.ceil(scaledHeight / 512);
  return { width: w, height: h, scaledWidth, scaledHeight, visionTokens, tileTokens };
}

/**
 * Measures request, model-visible response, image vision, and wire serialization bloat for one MCP call.
 */
export function measureMcpCall(name, args, mcpReply) {
  const requestStr = JSON.stringify({ name, arguments: args ?? {} });
  const request = estimateTextTokens(requestStr);

  const result = mcpReply && typeof mcpReply === 'object' && 'result' in mcpReply ? mcpReply.result : mcpReply;
  const content = Array.isArray(result?.content) ? result.content : [];

  let textTokens = 0;
  let textNaive = 0;
  let textChars = 0;
  let imageTokens = 0;
  let tileTokens = 0;
  let imageBytes = 0;
  const imageDimensions = [];

  const scrubbedContent = content.map(block => {
    if (!block || typeof block !== 'object') return block;
    if (block.type === 'text' && typeof block.text === 'string') {
      const m = estimateTextTokens(block.text);
      textTokens += m.bpeEst;
      textNaive += m.naive;
      textChars += m.chars;
      return block;
    }
    if (block.type === 'image' && typeof block.data === 'string') {
      const buf = Buffer.from(block.data, 'base64');
      imageBytes += buf.length;
      const dims = decodeImageDimensions(buf, block.mimeType ?? '');
      if (dims) {
        const est = estimateImageTokens(dims.width, dims.height);
        imageTokens += est.visionTokens;
        tileTokens += est.tileTokens;
        imageDimensions.push({ width: est.width, height: est.height, visionTokens: est.visionTokens });
      } else {
        imageTokens += 1200;
        tileTokens += 1200;
      }
      return { ...block, data: '' };
    }
    return block;
  });

  const wireObj = result && typeof result === 'object' ? { ...result, content: scrubbedContent } : result;
  const wireTextMetrics = estimateTextTokens(JSON.stringify(wireObj ?? null));
  const wireTotalTokens = wireTextMetrics.bpeEst + imageTokens;
  const responseModelTokens = textTokens + imageTokens;
  const totalCallTokens = request.bpeEst + responseModelTokens;
  const wireBloatRatio = responseModelTokens > 0 ? +(wireTotalTokens / responseModelTokens).toFixed(2) : 1;

  return {
    name,
    requestTokens: request.bpeEst,
    requestNaive: request.naive,
    requestChars: request.chars,
    textTokens,
    textNaive,
    textChars,
    imageTokens,
    tileTokens,
    imageBytes,
    imageDimensions,
    responseModelTokens,
    totalCallTokens,
    wireTotalTokens,
    wireBloatRatio,
  };
}

function deltaMetric(cur, base) {
  const diff = cur - base;
  const pct = base === 0 ? 0 : +((diff / base) * 100).toFixed(2);
  return { current: cur, baseline: base, delta: +(diff.toFixed(2)), deltaPct: pct };
}

/**
 * Compares a current token benchmark report against a saved baseline report.
 */
export function compareTokenReports(current, baseline) {
  const ch = current.headline ?? {};
  const bh = baseline.headline ?? {};

  const headlineDeltas = {
    catalogInteractiveTokens: deltaMetric(ch.catalogInteractiveTokens ?? 0, bh.catalogInteractiveTokens ?? 0),
    catalogReadTokens: deltaMetric(ch.catalogReadTokens ?? 0, bh.catalogReadTokens ?? 0),
    catalogInstructionsTokens: deltaMetric(ch.catalogInstructionsTokens ?? 0, bh.catalogInstructionsTokens ?? 0),
    avgTaskTokens: deltaMetric(ch.avgTaskTokens ?? 0, bh.avgTaskTokens ?? 0),
    avgPerCallTokens: deltaMetric(ch.avgPerCallTokens ?? 0, bh.avgPerCallTokens ?? 0),
    coldSessionTokens: deltaMetric(ch.coldSessionTokens ?? 0, bh.coldSessionTokens ?? 0),
    warmSession5TasksTokens: deltaMetric(ch.warmSession5TasksTokens ?? 0, bh.warmSession5TasksTokens ?? 0),
    wireBloatRatio: deltaMetric(ch.wireBloatRatio ?? 1, bh.wireBloatRatio ?? 1),
  };

  const scenarioDeltas = {};
  const baseById = new Map((baseline.scenarios ?? []).map(s => [s.id, s]));
  for (const s of current.scenarios ?? []) {
    const b = baseById.get(s.id);
    if (!b) continue;
    scenarioDeltas[s.id] = deltaMetric(s.totalTokens, b.totalTokens);
  }

  let verdict = 'UNCHANGED';
  if (!current.qualityGate?.passed) {
    verdict = 'INVALID_QUALITY';
  } else {
    const avgPct = headlineDeltas.avgTaskTokens.deltaPct;
    const catPct = headlineDeltas.catalogInteractiveTokens.deltaPct;
    const improved = headlineDeltas.avgTaskTokens.delta < 0 || headlineDeltas.catalogInteractiveTokens.delta < 0;
    const regressed = avgPct > 2 || catPct > 2;
    if (regressed && !improved) verdict = 'REGRESSION';
    else if (improved && avgPct <= 2 && catPct <= 2) verdict = 'IMPROVED';
    else if (improved && regressed) verdict = headlineDeltas.coldSessionTokens.delta < 0 ? 'IMPROVED' : 'REGRESSION';
  }

  return { verdict, headlineDeltas, scenarioDeltas };
}
