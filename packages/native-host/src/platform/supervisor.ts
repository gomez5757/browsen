import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

// Enter an unnamed kill-on-close job BEFORE starting any untrusted process.
// Only this hidden launcher holds the job handle. Descendants inherit membership.
const windowsLauncher = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BrowsenJob {
  [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, int length);
  [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Enter() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
    int size = IntPtr.Size == 8 ? 144 : 112;
    IntPtr info = Marshal.AllocHGlobal(size);
    Marshal.Copy(new byte[size], 0, info, size);
    Marshal.WriteInt32(info, 16, 0x2000);
    if (!SetInformationJobObject(job, 9, info, size) ||
        !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new InvalidOperationException("Cannot enter private job");
    Marshal.FreeHGlobal(info);
  }
}
'@
[BrowsenJob]::Enter()
& $env:BROWSEN_NODE -e $env:BROWSEN_LAUNCH
exit $LASTEXITCODE
`;

// A stable group leader survives TERM, so the PGID cannot be recycled before KILL.
const launcher = `
const [file,args,cwd] = JSON.parse(process.env.BROWSEN_TREE);
delete process.env.BROWSEN_TREE;
delete process.env.BROWSEN_LAUNCH;
delete process.env.BROWSEN_NODE;
const win = process.platform === 'win32';
if (!win) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 60000);
}
const child = require('node:child_process').spawn(file,args,{cwd,stdio:'ignore',windowsHide:true});
child.on('spawn', () => console.log(child.pid));
child.on('error', () => { console.log('failed'); if(win) process.exitCode = 1; });
child.on('exit', () => console.log('exit'));
`;

// A separate watchdog owns the only live process handle. EOF also fires on
// daemon crash. Never accept a PID from a caller, a file or the browser.
const watchdog = `
const win = process.platform === 'win32';
const child = require('node:child_process').spawn(
  win ? require('node:path').join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe') : process.execPath,
  win ? ['-NoProfile','-NonInteractive','-EncodedCommand',process.env.BROWSEN_JOB] : ['-e',process.env.BROWSEN_LAUNCH],
  {detached:!win, windowsHide:true, stdio:['ignore','pipe','inherit']});
let stopping = false;
function stop() {
  if (stopping || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  stopping = true;
  if (win) child.kill('SIGKILL');
  else {
    process.kill(-child.pid,'SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid,'SIGKILL');
    },150);
  }
}
process.stdin.resume().on('end',stop).on('error',stop);
process.stdout.on('error',stop);
require('node:readline').createInterface({input:child.stdout}).on('line',line => {
  if (/^[0-9]+$/.test(line)) console.log(line);
  else stop();
});
child.on('close', () => {
  const profile = process.env.BROWSEN_TEMP_PROFILE;
  if (profile) require('node:fs').rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:50});
  process.exit(0);
});
`;

export async function supervise(file: string, args: string[], cwd: string, temporaryProfile = false) {
  if (temporaryProfile && (dirname(cwd) !== resolve(tmpdir()) || !/^browsen-isolated-[a-zA-Z0-9]{6}$/.test(basename(cwd)))) {
    throw new Error('INVALID_REQUEST');
  }
  const startedAt = Date.now();
  const guard = spawn(process.execPath, ['-e', watchdog], {
    // On Windows libuv otherwise puts the guard in the daemon's kill-on-exit job.
    detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, BROWSEN_NODE: process.execPath, BROWSEN_LAUNCH: launcher,
      BROWSEN_JOB: Buffer.from(windowsLauncher, 'utf16le').toString('base64'),
      BROWSEN_TREE: JSON.stringify([file, args, cwd]), BROWSEN_TEMP_PROFILE: temporaryProfile ? cwd : '' },
  });
  guard.stdin.on('error', () => guard.stdin.destroy());
  const closed = once(guard, 'close').then(([code]) => code === 0, () => false);
  const timer = setTimeout(() => guard.stdin.end(), 10_000);
  try {
    const pid = await Promise.race([once(guard.stdout, 'data').then(([data]) => Number(data)), closed.then(() => 0)]);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Isolated launch failed');
    return { pid, startedAt, closed, async stop() {
      guard.stdin.end();
      if (!await closed) throw new Error('Tree termination unconfirmed');
      return { pid, startedAt, stopped: true as const };
    } };
  } finally {
    clearTimeout(timer);
  }
}
