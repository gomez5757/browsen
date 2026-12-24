param(
    [ValidateRange(0, 86400)][double] $DurationSeconds = 0,
    [string] $StopFile,
    [switch] $JsonLines
)
$ErrorActionPreference = 'Stop'
# extension-kpi.mjs consumes bare handles when invoked without arguments.
$legacy = $PSBoundParameters.Count -eq 0
$clock = [Diagnostics.Stopwatch]::StartNew()
$seq = 0
$window = [IntPtr]::Zero
function Write-Sample([string] $kind, [string] $reason = '') {
    if ($legacy) {
        if ($kind -eq 'observer_error') { throw $reason }
        if ($kind -ne 'stopped') { [Console]::WriteLine($window.ToInt64()) }
        return
    }
    $script:seq++
    $owner = [uint32]0
    $title = [Text.StringBuilder]::new(1024)
    if ($window -ne [IntPtr]::Zero) {
        [void][ForegroundWatcher]::GetWindowThreadProcessId($window, [ref]$owner)
        [void][ForegroundWatcher]::GetWindowText($window, $title, $title.Capacity)
    }
    [Console]::WriteLine((ConvertTo-Json -Compress -InputObject ([ordered]@{
        seq = $script:seq
        timestamp = [DateTime]::UtcNow.ToString('o')
        monotonicMs = $clock.ElapsedMilliseconds
        hwnd = $window.ToInt64()
        pid = $owner
        title = $title.ToString()
        kind = $kind
        reason = $reason
    })))
}

try {
if (!$legacy) { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class ForegroundWatcher {
    private delegate void EventCallback(IntPtr hook, uint type, IntPtr window,
        int objectId, int childId, uint threadId, uint eventTime);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module,
        EventCallback callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int length);

    // Out-of-context events arrive on the installing thread during DoEvents.
    public static readonly Queue<IntPtr> Changes = new Queue<IntPtr>();
    private static readonly EventCallback callback =
        (hook, type, window, obj, child, thread, time) => Changes.Enqueue(window);
    private static IntPtr handle;

    public static void Start() {
        const uint Foreground = 3;
        handle = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, callback, 0, 0, 0);
        if (handle == IntPtr.Zero) throw new Win32Exception();
    }
    public static void Stop() {
        if (!UnhookWinEvent(handle)) throw new Win32Exception();
    }
}
'@
    [ForegroundWatcher]::Start()
    try {
        $window = [ForegroundWatcher]::GetForegroundWindow()
        if ($window -eq [IntPtr]::Zero) { throw 'No foreground window' }
        $clock.Restart()
        Write-Sample heartbeat
        $lastBeat = 0
        $lastPoll = 0
        do {
            Start-Sleep -Milliseconds 20
            $done = ($DurationSeconds -gt 0 -and $clock.Elapsed.TotalSeconds -ge $DurationSeconds) -or
                ($StopFile -and (Test-Path -LiteralPath $StopFile))
            [Windows.Forms.Application]::DoEvents()
            $current = [ForegroundWatcher]::GetForegroundWindow()
            while ([ForegroundWatcher]::Changes.Count) {
                $window = [ForegroundWatcher]::Changes.Dequeue()
                if ($window -eq [IntPtr]::Zero) { throw 'Invalid hook handle' }
                Write-Sample foreground_change
            }
            if ($current -ne $window) { throw 'Hook and foreground poll disagree' }
            $now = $clock.ElapsedMilliseconds
            if ($now - $lastPoll -gt 1500) { throw 'Observer stalled' }
            $lastPoll = $now
            if ($done -or $now - $lastBeat -ge 500) {
                Write-Sample heartbeat
                $lastBeat = $now
            }
        } until ($done)
    } finally {
        [ForegroundWatcher]::Stop()
    }
} catch {
    Write-Sample observer_error $_.Exception.Message
    exit 1
} finally {
    Write-Sample stopped
}
