import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractKit } from '../../packages/cli-mcp/dist/kit.js';

const browsers = ['chrome', 'brave'];
const pack = fileURLToPath(new URL('../release/package-runtime.mjs', import.meta.url));

async function probe(dir, home, browser) {
  await mkdir(home);
  const env = { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, APPDATA: home,
    LOCALAPPDATA: home, XDG_CONFIG_HOME: home, BROWSEN_NO_AUTOSTART: '1' };
  const node = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
  const bin = join(dir, 'cli/dist/bin.js');
  if (browser === browsers[0]) {
    // Empty profiles never start the daemon or load the installed host.
    execFileSync(node, ['--no-global-search-paths', '--input-type=module', '-e', `
      const modules = new URL('./node_modules/', import.meta.url).href;
      for (const name of ['zod', '@browsen/core-protocol', '@browsen/native-host',
        '@browsen/relay-bridge', '@browsen/relay-bridge/daemon', '@browsen/relay-bridge/auth']) {
        if (!import.meta.resolve(name).startsWith(modules)) throw new Error('External dependency: ' + name);
        await import(name);
      }
      await import('./cli/dist/tools.js');
    `], { cwd: dir, env, windowsHide: true, timeout: 30000 });
  }
  function cli(args, expected = 0) {
    const result = spawnSync(node, ['--no-global-search-paths', bin, ...args],
      { cwd: home, env, windowsHide: true, encoding: 'utf8', timeout: 30000 });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return args.includes('--json') ? JSON.parse(result.stdout) : result.stderr.trim();
  }

  const config = join(home, 'mcp.json');
  const profile = join(home, 'profiles');
  await mkdir(profile);
  const source = join(dir, 'extensions/chrome');
  const args = ['setup', '--browser', browser,
    '--user-data-dir', profile, '--state-dir', join(home, 'state'),
    '--client', 'cursor', '--config', config, '--json'];
  function setup(dryRun) {
    const result = cli(dryRun ? [...args, '--source', source, '--dry-run'] : args);
    assert.equal(result.stages.find(s => s.stage === 'source').folder, source);
    assert.equal(result.dryRun, dryRun);
    assert(result.stages.some(s => s.browser === browser && s.stage === 'load' && s.status === 'required'));
    return result.stages.find(s => s.stage === 'client').status;
  }
  const preview = setup(true);
  assert.equal(preview, 'preview');
  assert(!existsSync(config));
  const first = setup(false);
  assert.equal(first, 'changed');
  const installed = await readFile(config, 'utf8');
  assert.deepEqual(JSON.parse(installed).mcpServers.browsen, { command: node, args: [bin, 'mcp'] });
  const second = setup(false);
  assert.equal(second, 'unchanged');
  assert.equal(await readFile(config, 'utf8'), installed);

  // Empty profiles deliberately have no registered native host or authenticated bridge.
  const doctor = cli(['doctor', browser, '--json'], 1);
  assert.equal(doctor.browser, browser);
  assert.equal(doctor.code, 'HOST_MISSING');
  const status = cli(['status'], 1);
  assert.match(status, /No authenticated local bridge/);
  return { browser, setup: { preview, first, second, loadRequired: true }, doctor, status };
}

async function run(output) {
  const root = await mkdtemp(join(tmpdir(), 'browsen-install-'));
  try {
    const archive = join(root, 'runtime.zip');
    const hash = execFileSync(process.execPath, [pack, archive],
      { cwd: root, encoding: 'utf8', windowsHide: true }).split(' ')[0];
    assert.match(hash, /^[a-f0-9]{64}$/);
    const badHash = (hash[0] === '0' ? '1' : '0') + hash.slice(1);
    const target = join(root, 'kit');
    await assert.rejects(extractKit(archive, badHash, target), /Kit SHA-256 mismatch/);
    assert(!existsSync(target));
    const dir = await realpath(await extractKit(archive, hash, target));
    const results = [];
    for (const browser of browsers) results.push(await probe(dir, join(root, browser), browser));
    if (output) await copyFile(archive, output, constants.COPYFILE_EXCL);
    return { hash, cli: 'kit', results };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  const { values } = parseArgs({ options: { json: { type: 'boolean' }, runs: { type: 'string', default: '1' },
    archive: { type: 'string' } } });
  const runs = Number(values.runs);
  assert(Number.isSafeInteger(runs) && runs > 0, 'Expected --runs <positive integer>');
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await run(i === runs - 1 ? values.archive : undefined));
  console.log(JSON.stringify({ platform: process.platform, browsers, runs, samples,
    hashCheckBlockedTampered: true, setupIdempotent: true, passed: true }, null, values.json ? 0 : 2));
} catch (error) {
  console.log(JSON.stringify({ platform: process.platform, browsers, passed: false, error: error.message }));
  process.exitCode = 1;
}
