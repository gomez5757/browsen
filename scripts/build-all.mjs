import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');

// Dependency DAG derived from workspace package.json dependencies.
// Each task spawns Node directly to avoid per-workspace npm CLI wrapper overhead.
const tasks = [
  { id: 'core-protocol', deps: [], steps: [{ cwd: 'packages/core-protocol', args: [tsc, '-p', 'tsconfig.build.json'] }] },
  { id: 'cloud-relay', deps: [], steps: [{ cwd: 'cloud-relay', args: [tsc, '-p', 'tsconfig.build.json'] }] },
  { id: 'native-host', deps: ['core-protocol'], steps: [{ cwd: 'packages/native-host', args: [tsc, '-p', 'tsconfig.build.json'] }] },
  { id: 'browser-drivers', deps: ['core-protocol'], steps: [{ cwd: 'packages/browser-drivers', args: [tsc, '-p', 'tsconfig.build.json'] }] },
  {
    id: 'browser-extension:chrome',
    deps: ['core-protocol'],
    steps: [{ cwd: 'packages/browser-extension', args: ['--import', '../../scripts/release/chrome-no-jit.mjs', 'scripts/build-chrome.mjs'] }],
  },
  {
    id: 'browser-extension:firefox',
    deps: ['core-protocol'],
    steps: [{ cwd: 'packages/browser-extension', args: ['scripts/build-firefox.mjs'] }],
  },
  { id: 'relay-bridge', deps: ['core-protocol', 'native-host'], steps: [{ cwd: 'packages/relay-bridge', args: [tsc, '-p', 'tsconfig.build.json'] }] },
  {
    id: 'browsen',
    deps: ['core-protocol', 'relay-bridge'],
    steps: [
      { cwd: 'packages/cli-mcp', args: [tsc, '-p', 'tsconfig.build.json'] },
      { cwd: 'packages/cli-mcp', args: ['scripts/bundle-bin.mjs'] },
    ],
  },
];

function runStep(cwd, args) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { cwd: resolve(root, cwd), stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) done({ stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
      else {
        const error = new Error(`Exited with code ${code}`);
        error.stdout = Buffer.concat(out);
        error.stderr = Buffer.concat(err);
        reject(error);
      }
    });
  });
}

async function runTask(task) {
  const stdout = [], stderr = [];
  for (const step of task.steps) {
    try {
      const res = await runStep(step.cwd, step.args);
      if (res.stdout.length) stdout.push(res.stdout);
      if (res.stderr.length) stderr.push(res.stderr);
    } catch (error) {
      if (error.stdout?.length) stdout.push(error.stdout);
      if (error.stderr?.length) stderr.push(error.stderr);
      const wrapped = new Error(`[${task.id}] ${error.message}`);
      wrapped.stdout = Buffer.concat(stdout);
      wrapped.stderr = Buffer.concat(stderr);
      throw wrapped;
    }
  }
  return { id: task.id, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

const byId = new Map(tasks.map(task => [task.id, task]));
const done = new Set();
const active = new Map();
let failed;

function flush(label, stdout, stderr) {
  if (stdout?.length) process.stdout.write(stdout);
  if (stderr?.length) process.stderr.write(stderr);
  if (!stdout?.length) process.stdout.write(`Built ${label}\n`);
}

await new Promise((resolveAll, rejectAll) => {
  function schedule() {
    if (failed) return;
    if (done.size === tasks.length) { resolveAll(); return; }
    for (const task of tasks) {
      if (done.has(task.id) || active.has(task.id)) continue;
      if (!task.deps.every(dep => done.has(dep))) continue;
      if (!byId.has(task.id)) continue;
      const promise = runTask(task).then(result => {
        active.delete(task.id);
        done.add(task.id);
        if (!failed) flush(result.id, result.stdout, result.stderr);
        schedule();
      }, error => {
        active.delete(task.id);
        if (!failed) {
          failed = error;
          if (error.stdout?.length) process.stdout.write(error.stdout);
          if (error.stderr?.length) process.stderr.write(error.stderr);
          process.stderr.write(`${error.message}\n`);
          rejectAll(error);
        }
      });
      active.set(task.id, promise);
    }
  }
  schedule();
}).catch(() => { process.exitCode = 1; });
