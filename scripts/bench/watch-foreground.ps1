$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class ForegroundWatcher {
    private delegate void EventCallback(IntPtr hook, uint type, IntPtr window,
        int objectId, int childId, uint threadId, uint eventTime);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module,
        EventCallback callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    public static void Run() {
        const uint Foreground = 3;
        EventCallback callback = (hook, type, window, obj, child, thread, time) =>
            Console.WriteLine(window.ToInt64());
        var handle = SetWinEventHook(Foreground, Foreground, IntPtr.Zero, callback, 0, 0, 0);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        try {
            Console.WriteLine(GetForegroundWindow().ToInt64());
            Application.Run();
        } finally {
            UnhookWinEvent(handle);
            GC.KeepAlive(callback);
        }
    }
}
'@
[ForegroundWatcher]::Run()
