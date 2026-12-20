using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

internal static class Bridge {
    private static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes {
        public int Length;
        public IntPtr Descriptor;
        public int Inherit;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(
        string sddl, uint revision, out IntPtr descriptor, IntPtr size);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr pointer);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string path, uint access, uint mode,
        uint instances, uint outbound, uint inbound, uint timeout, ref SecurityAttributes security);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle handle, out uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out IntPtr token);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static void VerifyPeer(PipeStream pipe, bool server) {
        uint pid;
        bool found = server ? GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid)
                            : GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid);
        if (!found) throw new Win32Exception();
        using (var process = OpenProcess(0x1000, false, pid)) { // PROCESS_QUERY_LIMITED_INFORMATION
            IntPtr token;
            if (process.IsInvalid || !OpenProcessToken(process, 8, out token)) throw new Win32Exception();
            try {
                using (var identity = new WindowsIdentity(token)) {
                    if (!User.Equals(identity.User)) throw new UnauthorizedAccessException();
                }
            } finally { CloseHandle(token); }
        }
        if (!server) VerifyAcl(pipe.GetAccessControl());
    }

    private static void VerifyAcl(ObjectSecurity security) {
        // An elevated process gives new files to the Administrators group, which can already read everything.
        var owner = security.GetOwner(typeof(SecurityIdentifier));
        if (!User.Equals(owner) && !new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null).Equals(owner)) {
            throw new UnauthorizedAccessException();
        }
        var dacl = new RawSecurityDescriptor(security.GetSecurityDescriptorBinaryForm(), 0).DiscretionaryAcl;
        if (dacl == null || dacl.Count != 1) throw new UnauthorizedAccessException();
        var rule = dacl[0] as CommonAce;
        if (rule == null || rule.AceQualifier != AceQualifier.AccessAllowed || !User.Equals(rule.SecurityIdentifier)) {
            throw new UnauthorizedAccessException();
        }
    }

    private static void Acl(string path, string operation) {
        if (operation == "create") {
            var security = new DirectorySecurity();
            security.SetSecurityDescriptorSddlForm("O:" + User + "D:P(A;OICI;FA;;;" + User + ")");
            Directory.CreateDirectory(path, security);
        }
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
        var sections = AccessControlSections.Owner | AccessControlSections.Access;
        if ((attributes & FileAttributes.Directory) != 0) {
            if (operation == "file") throw new UnauthorizedAccessException();
            var security = Directory.GetAccessControl(path, sections);
            if (!security.AreAccessRulesProtected) throw new UnauthorizedAccessException();
            VerifyAcl(security);
        } else {
            if (operation != "file") throw new UnauthorizedAccessException();
            VerifyAcl(File.GetAccessControl(path, sections));
        }
    }

    private static void AclBatch(string[] args) {
        if (args.Length < 3 || args.Length % 2 != 1) throw new ArgumentException();
        for (int i = 1; i < args.Length; i += 2) {
            if (args[i] != "directory" && args[i] != "file") throw new ArgumentException();
            Acl(args[i + 1], args[i]);
        }
        Console.WriteLine(User.Value);
    }

    private static NamedPipeServerStream CreatePipe(string name, bool first) {
        IntPtr descriptor;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor("O:" + User + "D:P(A;;GA;;;" + User + ")",
            1, out descriptor, IntPtr.Zero)) throw new Win32Exception();
        try {
            var security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = descriptor };
            // Duplex, overlapped, first creator; reject remote clients at the kernel boundary.
            var handle = CreateNamedPipe(@"\\.\pipe\" + name, 0x40000003u | (first ? 0x80000u : 0u),
                8, 255, 65536, 65536, 0, ref security);
            if (handle.IsInvalid) throw new Win32Exception();
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        } finally { LocalFree(descriptor); }
    }

    private static Task Pump(Stream input, Stream output) {
        // Console handles can block synchronously even when reached through CopyToAsync.
        return Task.Run(async () => {
            var buffer = new byte[65536];
            int count;
            while ((count = await input.ReadAsync(buffer, 0, buffer.Length)) != 0) {
                await output.WriteAsync(buffer, 0, count);
                await output.FlushAsync(); // Flush redirected process streams before waiting for another frame.
            }
        });
    }

    private static void Relay(Stream input, Stream output, Stream peer) {
        Task.WhenAny(Pump(input, peer), Pump(peer, output)).GetAwaiter().GetResult().GetAwaiter().GetResult();
    }

    private static void ServePeer(NamedPipeServerStream pipe, int port, byte[] secret) {
        using (pipe) {
            try {
                VerifyPeer(pipe, true);
                using (var client = new TcpClient(AddressFamily.InterNetwork)) {
                    client.NoDelay = true;
                    client.Connect(IPAddress.Loopback, port);
                    using (var stream = client.GetStream()) {
                        stream.Write(secret, 0, secret.Length);
                        Relay(stream, stream, pipe);
                    }
                }
            } catch (Exception) { Console.Error.WriteLine("Browsen rejected or disconnected a pipe peer."); }
        }
    }

    private static void Serve(string name, int port) {
        var secret = Convert.FromBase64String(Environment.GetEnvironmentVariable("BROWSEN_PIPE_PROXY_KEY"));
        Environment.SetEnvironmentVariable("BROWSEN_PIPE_PROXY_KEY", null);
        var listener = CreatePipe(name, true);
        // The parent closes stdin on shutdown. EOF also stops an orphaned listener.
        var shutdown = Task.Run(() => Console.OpenStandardInput().ReadByte());
        try {
            Console.WriteLine("ready");
            while (true) {
                var accepted = listener.WaitForConnectionAsync();
                if (Task.WhenAny(accepted, shutdown).GetAwaiter().GetResult() == shutdown) return;
                accepted.GetAwaiter().GetResult();
                var connected = listener;
                listener = CreatePipe(name, false);
                Task.Run(() => ServePeer(connected, port, secret));
            }
        } finally { listener.Dispose(); }
    }

    private static void Connect(string name) {
        using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification)) {
            pipe.Connect(3000);
            VerifyPeer(pipe, false);
            Relay(Console.OpenStandardInput(), Console.OpenStandardOutput(), pipe);
        }
    }

    private static int LaunchHost() {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        var options = new ProcessStartInfo(Path.Combine(root, "node.exe"), "\"" + Path.Combine(root, "dist", "host-main.js") + "\"");
        options.UseShellExecute = false;
        options.CreateNoWindow = true;
        options.RedirectStandardInput = true;
        options.RedirectStandardOutput = true;
        options.EnvironmentVariables["BROWSEN_WINDOWS_HELPER"] = Path.Combine(root, "bridge.exe");
        options.EnvironmentVariables.Remove("NODE_OPTIONS");
        options.EnvironmentVariables.Remove("NODE_PATH");
        using (var host = Process.Start(options)) {
            var input = Pump(Console.OpenStandardInput(), host.StandardInput.BaseStream);
            var output = Pump(host.StandardOutput.BaseStream, Console.OpenStandardOutput());
            if (Task.WhenAny(input, output).GetAwaiter().GetResult() == input) host.StandardInput.BaseStream.Close();
            try { output.GetAwaiter().GetResult(); }
            finally { if (!host.WaitForExit(3000)) host.Kill(); }
            return host.ExitCode;
        }
    }

    private static int Main(string[] args) {
        try {
            if (Path.GetFileName(Environment.GetCommandLineArgs()[0]).Equals("browsen-host.exe", StringComparison.OrdinalIgnoreCase)) {
                return LaunchHost();
            }
            switch (args[0]) {
                case "sid": Console.WriteLine(User.Value); break;
                case "acl": Acl(args[2], args[1]); break;
                case "acl-batch": AclBatch(args); break;
                case "listen": Serve(args[1], int.Parse(args[2])); break;
                case "connect": Connect(args[1]); break;
                default: return 1;
            }
            return 0;
        } catch (Exception error) {
            Console.Error.WriteLine("Browsen Windows helper failed: " + error.GetType().Name + " (" + error.HResult + ").");
            return 1;
        }
    }
}
