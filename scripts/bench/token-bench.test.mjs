import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { startTokenFixtureServer } from './token-fixtures.mjs';
import {
  compareTokenReports,
  decodeImageDimensions,
  estimateImageTokens,
  estimateTextTokens,
  measureMcpCall,
} from './token-metrics.mjs';

const execFileAsync = promisify(execFile);

test('estimateTextTokens returns zero for empty input and penalizes dense JSON escapes over prose', () => {
  assert.deepEqual(estimateTextTokens(''), { bpeEst: 0, naive: 0, chars: 0, utf8Bytes: 0 });

  const prose = 'Operational teams verify quarterly ledgers and save clean dispatch confirmations.';
  const denseJson = JSON.stringify({
    steps: [{ do: 'fill', value: 'Line1\nLine2\t"quoted"\\slash', ref: 'e12' }],
  });

  const p = estimateTextTokens(prose);
  const j = estimateTextTokens(denseJson);
  assert.ok(p.bpeEst > 0 && p.naive > 0);
  assert.ok(j.bpeEst > j.naive, `Expected dense JSON bpeEst (${j.bpeEst}) > naive (${j.naive})`);
  assert.ok(j.bpeEst / j.chars > p.bpeEst / p.chars, 'Dense JSON must have higher token/char density than plain prose');
});

test('decodeImageDimensions & estimateImageTokens handle PNG, WebP (VP8X/VP8L), and JPEG headers', () => {
  // Minimal 24-byte PNG header with IHDR width=1280, height=720
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  assert.deepEqual(decodeImageDimensions(png, 'image/png'), { width: 1280, height: 720 });

  // Minimal WebP VP8X (1024x768 -> minus 1 = 1023, 767)
  const webpX = Buffer.alloc(30);
  webpX.write('RIFF', 0, 'ascii');
  webpX.write('WEBP', 8, 'ascii');
  webpX.write('VP8X', 12, 'ascii');
  webpX.writeUInt32LE(10, 16);
  webpX.writeUIntLE(1023, 24, 3);
  webpX.writeUIntLE(767, 27, 3);
  assert.deepEqual(decodeImageDimensions(webpX, 'image/webp'), { width: 1024, height: 768 });

  // Minimal WebP VP8L (800x600)
  const webpL = Buffer.alloc(25);
  webpL.write('RIFF', 0, 'ascii');
  webpL.write('WEBP', 8, 'ascii');
  webpL.write('VP8L', 12, 'ascii');
  webpL.writeUInt32LE(5, 16);
  webpL[20] = 0x2f;
  const packed = ((600 - 1) << 14) | (800 - 1);
  webpL.writeUInt32LE(packed >>> 0, 21);
  assert.deepEqual(decodeImageDimensions(webpL, 'image/webp'), { width: 800, height: 600 });

  // Minimal JPEG SOI + APP0 + SOF0 (640x480)
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  assert.deepEqual(decodeImageDimensions(jpeg, 'image/jpeg'), { width: 640, height: 480 });

  const imgEst = estimateImageTokens(1280, 720);
  assert.equal(imgEst.visionTokens, Math.ceil((1280 * 720) / 750));
  const scaledEst = estimateImageTokens(3136, 1568);
  assert.equal(scaledEst.scaledWidth, 1568);
  assert.equal(scaledEst.scaledHeight, 784);
});

test('measureMcpCall exposes structuredContent wire bloat and measures image vision without base64 inflation', () => {
  const payload = { tabId: 42, text: 'Account summary '.repeat(20) };
  const bloated = measureMcpCall('browsen_tree', { tabId: 42 }, {
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      _meta: { untrustedPageContent: true },
    },
  });
  assert.ok(bloated.wireBloatRatio > 1.8, `Expected wireBloatRatio > 1.8, got ${bloated.wireBloatRatio}`);

  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(900, 16);
  png.writeUInt32BE(520, 20);
  const shot = measureMcpCall('browsen_screenshot', { tabId: 42 }, {
    result: {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: '{"bytes":24,"maskedCount":3}' },
      ],
    },
  });
  assert.equal(shot.imageTokens, Math.ceil((900 * 520) / 750));
  assert.ok(shot.imageDimensions[0].width === 900 && shot.imageDimensions[0].height === 520);
});

test('compareTokenReports flags INVALID_QUALITY, IMPROVED, and REGRESSION cleanly', () => {
  const base = {
    headline: { catalogInteractiveTokens: 10000, catalogReadTokens: 3000, avgTaskTokens: 2000, avgPerCallTokens: 500, coldSessionTokens: 12000, warmSession5TasksTokens: 20000, wireBloatRatio: 2.0 },
    scenarios: [{ id: 'S1', totalTokens: 2000 }],
    qualityGate: { passed: true },
  };
  const better = {
    headline: { catalogInteractiveTokens: 4000, catalogReadTokens: 2500, avgTaskTokens: 1200, avgPerCallTokens: 300, coldSessionTokens: 5200, warmSession5TasksTokens: 10000, wireBloatRatio: 1.05 },
    scenarios: [{ id: 'S1', totalTokens: 1200 }],
    qualityGate: { passed: true },
  };
  const broken = { ...better, qualityGate: { passed: false } };
  const worse = { ...base, headline: { ...base.headline, avgTaskTokens: 2500 } };

  assert.equal(compareTokenReports(better, base).verdict, 'IMPROVED');
  assert.equal(compareTokenReports(broken, base).verdict, 'INVALID_QUALITY');
  assert.equal(compareTokenReports(worse, base).verdict, 'REGRESSION');
});

test('startTokenFixtureServer serves realistic multi-origin S1-S7 fixtures without external URLs', async () => {
  const srv = await startTokenFixtureServer();
  try {
    assert.ok(srv.sizes.s1Bytes >= 25_000, `S1 too small: ${srv.sizes.s1Bytes}`);
    assert.ok(srv.sizes.s2Bytes >= 15_000, `S2 too small: ${srv.sizes.s2Bytes}`);
    assert.ok(srv.sizes.s3CombinedBytes >= 15_000, `S3 too small: ${srv.sizes.s3CombinedBytes}`);
    assert.ok(srv.sizes.s4ABytes >= 50_000, `S4A too small: ${srv.sizes.s4ABytes}`);
    assert.ok(srv.sizes.s6Bytes >= 75_000, `S6 too small: ${srv.sizes.s6Bytes}`);

    const pages = [
      `${srv.originA}/s1-article.html`,
      `${srv.originA}/s2-form-workflow.html`,
      `${srv.originA}/s3-multiframe-portal.html`,
      `${srv.originB}/s3-cross-frame.html`,
      `${srv.originA}/s4-reconcile-a.html`,
      `${srv.originB}/s4-reconcile-b.html`,
      `${srv.originA}/s5-spa-dashboard.html`,
      `${srv.originA}/s6-heavy-catalog.html`,
      `${srv.originA}/s7-visual-canvas.html`,
    ];
    for (const url of pages) {
      const res = await fetch(url);
      assert.equal(res.status, 200, `Expected 200 for ${url}`);
      const html = await res.text();
      assert.ok(!/https?:\/\/(?!127\.0\.0\.1|schema\.org)/.test(html), `Unexpected external URL in ${url}`);
    }
  } finally {
    await srv.close();
  }
});

test('token-bench --offline --json passes quality gate and reports catalog overhead', async () => {
  const { stdout } = await execFileAsync(process.execPath, ['scripts/bench/token-bench.mjs', '--offline', '--json']);
  const report = JSON.parse(stdout);
  assert.equal(report.mode, 'offline');
  assert.equal(report.qualityGate.passed, true);
  assert.ok(report.headline.catalogInteractiveTokens > 0);
  assert.ok(report.headline.catalogReadTokens > 0);
  assert.ok(report.headline.catalogInstructionsTokens > 0);
  assert.ok(report.headline.catalogInteractiveTokens <= 2200, `Expected default interactive <= 2200, got ${report.headline.catalogInteractiveTokens}`);
  assert.ok(report.headline.catalogReadTokens <= 950, `Expected default strict_read <= 950, got ${report.headline.catalogReadTokens}`);
  assert.equal(report.headline.catalogInteractiveWithInstructionsTokens, report.headline.catalogInteractiveTokens + report.headline.catalogInstructionsTokens);
  assert.equal(report.headline.catalogReadWithInstructionsTokens, report.headline.catalogReadTokens + report.headline.catalogInstructionsTokens);
  // Pin both authority boundaries from 50324da, including the names behind each count.
  const { listTools } = await import('../../packages/cli-mcp/dist/tools.js');
  const read = [
    'tabs', 'spaces', 'tree', 'read', 'timings', 'accessibility', 'screenshot', 'diagnostics',
    'snapshot', 'state_peek', 'extract_table', 'extract_fields', 'query', 'page_cursor',
    'reconcile_preview', 'wait_settled', 'network',
  ];
  const interactive = [
    ...read, 'webmcp', 'storage', 'collect', 'open', 'run', 'space_close', 'tab_close',
    'act', 'batch_act', 'fetch_in_session', 'handover', 'download_watch', 'upload_local', 'recipe_run',
  ];
  for (const [mode, names] of Object.entries({ strict_read: read, interactive })) {
    assert.equal(report.catalogs[mode].toolCount, names.length);
    assert.deepEqual(listTools(mode).map(tool => tool.name).sort(), names.map(name => 'browsen_' + name).sort());
  }
});
