// NotiqProbe.exe: NOTIQ's Windows readings for activity insights (from Activity Recorder's ActivityRecorder.exe, 0.1.0-0.4.2,
// keeping its tested reading code: classes Native, AppInfo and Probe are unchanged).
//   - Every 2 s: which program is in front (exe, file location, product, company, signer) and the seconds since the
//     last keyboard or mouse input. Never window titles, what is typed, or anything on the screen.
//   - Every 60 s: the signed-in person's running programs (file location, signer).
//   - Lock, unlock, sleep and wake, from Windows' own events. Nothing is read while the PC is locked or asleep.
// It has no window, tray icon or installer: NOTIQ (activity/controller.mjs) starts it hidden, reads one JSON line per
// reading from its standard output, and stops it by closing its standard input (or sending "quit"); it also stops when
// NOTIQ goes away, so it can never be left running. One copy at a time (Local\NotiqProbe).
//   Lines: { type: 'hello', t, computer, user, os } once, then { type: 'fg', ... }, { type: 'procs', ... },
//          { type: 'session', t, event }.
// Options:
//   --check   a self-test without any window; prints JSON (yes/no answers and counts only, no program names)
//   --bench   times the readings (no names; nothing written); prints JSON
// Environment (tests): NOTIQ_ACTIVITY_TEST=1 (its own one-copy lock), NOTIQ_ACTIVITY_FAKE=1 (made-up readings: nothing
// on the PC is looked at), NOTIQ_ACTIVITY_SAMPLE_MS, NOTIQ_ACTIVITY_PROCS_MS.
// Built with the C# compiler that ships with Windows (.NET Framework 4, C# 5): scripts/build-activity-probe.mjs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

static class Native
{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct WINTRUST_FILE_INFO { public uint cbStruct; public string pcwszFilePath; public IntPtr hFile; public IntPtr pgKnownSubject; }
    [StructLayout(LayoutKind.Sequential)]
    public struct WINTRUST_DATA
    {
        public uint cbStruct; public IntPtr pPolicyCallbackData; public IntPtr pSIPClientData; public uint dwUIChoice;
        public uint fdwRevocationChecks; public uint dwUnionChoice; public IntPtr pFile; public uint dwStateAction;
        public IntPtr hWVTStateData; public IntPtr pwszURLReference; public uint dwProvFlags; public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }
    [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
    public static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref WINTRUST_DATA data);
}

class AppInfo
{
    public string Exe, Path, Product, Company, Signer, Signed;
}

static class Probe
{
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    static readonly string Profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    static readonly Dictionary<string, AppInfo> Cache = new Dictionary<string, AppInfo>(StringComparer.OrdinalIgnoreCase);

    public static string ProcessPath(uint pid)
    {
        if (pid == 0) return null;
        IntPtr h = Native.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            StringBuilder sb = new StringBuilder(1024);
            uint size = (uint)sb.Capacity;
            return Native.QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : null;
        }
        finally { Native.CloseHandle(h); }
    }

    /// The program that owns the window in front. Store apps run inside ApplicationFrameHost.exe: the app's own
    /// process is the one behind a child window.
    public static uint ForegroundPid()
    {
        IntPtr hwnd = Native.GetForegroundWindow();
        if (hwnd == IntPtr.Zero) return 0;
        uint pid;
        Native.GetWindowThreadProcessId(hwnd, out pid);
        string path = ProcessPath(pid);
        if (path != null && System.IO.Path.GetFileName(path).Equals("ApplicationFrameHost.exe", StringComparison.OrdinalIgnoreCase))
        {
            uint host = pid, inner = 0;
            Native.EnumChildWindows(hwnd, delegate (IntPtr child, IntPtr l)
            {
                uint p;
                Native.GetWindowThreadProcessId(child, out p);
                if (p != host) { inner = p; return false; }
                return true;
            }, IntPtr.Zero);
            if (inner != 0) pid = inner;
        }
        return pid;
    }

    public static int IdleSeconds()
    {
        Native.LASTINPUTINFO li = new Native.LASTINPUTINFO();
        li.cbSize = (uint)Marshal.SizeOf(typeof(Native.LASTINPUTINFO));
        if (!Native.GetLastInputInfo(ref li)) return -1;
        uint ms = unchecked((uint)Environment.TickCount - li.dwTime);
        return (int)(ms / 1000);
    }

    /// The person's own folder is written as %USERPROFILE%, so file locations do not repeat their user name.
    public static string ShortPath(string p)
    {
        if (!string.IsNullOrEmpty(Profile) && p.StartsWith(Profile + "\\", StringComparison.OrdinalIgnoreCase))
            return "%USERPROFILE%" + p.Substring(Profile.Length);
        return p;
    }

    static string Clean(string s)
    {
        if (s == null) return null;
        s = s.Trim();
        return s.Length == 0 ? null : (s.Length > 120 ? s.Substring(0, 120) : s);
    }

    /// "valid", "invalid", "none" (no signature in the file; Windows' own programs are often signed through a
    /// catalog instead, which this MVP does not check) or "unknown". Revocation is not checked: nothing goes online.
    public static string SignatureState(string path)
    {
        Native.WINTRUST_FILE_INFO file = new Native.WINTRUST_FILE_INFO();
        file.cbStruct = (uint)Marshal.SizeOf(typeof(Native.WINTRUST_FILE_INFO));
        file.pcwszFilePath = path;
        IntPtr pFile = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Native.WINTRUST_FILE_INFO)));
        Marshal.StructureToPtr(file, pFile, false);
        Native.WINTRUST_DATA data = new Native.WINTRUST_DATA();
        data.cbStruct = (uint)Marshal.SizeOf(typeof(Native.WINTRUST_DATA));
        data.dwUIChoice = 2;               // WTD_UI_NONE
        data.fdwRevocationChecks = 0;      // WTD_REVOKE_NONE
        data.dwUnionChoice = 1;            // WTD_CHOICE_FILE
        data.pFile = pFile;
        data.dwStateAction = 1;            // WTD_STATEACTION_VERIFY
        data.dwProvFlags = 0x10 | 0x1000;  // WTD_REVOCATION_CHECK_NONE | WTD_CACHE_ONLY_URL_RETRIEVAL
        Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");   // WINTRUST_ACTION_GENERIC_VERIFY_V2
        try
        {
            int r = Native.WinVerifyTrust(IntPtr.Zero, ref action, ref data);
            data.dwStateAction = 2;        // WTD_STATEACTION_CLOSE
            Native.WinVerifyTrust(IntPtr.Zero, ref action, ref data);
            if (r == 0) return "valid";
            uint u = unchecked((uint)r);
            if (u == 0x800B0100 || u == 0x800B0003) return "none";       // no signature; unknown file format
            if (u == 0x80092003 || u == 0x80070002 || u == 0x80070005) return "unknown";   // file could not be read
            return "invalid";
        }
        catch { return "unknown"; }
        finally
        {
            Marshal.DestroyStructure(pFile, typeof(Native.WINTRUST_FILE_INFO));
            Marshal.FreeHGlobal(pFile);
        }
    }

    static string SignerName(string path)
    {
        try
        {
            X509Certificate2 cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(path));
            return Clean(cert.GetNameInfo(X509NameType.SimpleName, false));
        }
        catch { return null; }
    }

    /// Product, company and signer of a program file (looked up once per file).
    public static AppInfo Info(string fullPath)
    {
        AppInfo info;
        lock (Cache) { if (Cache.TryGetValue(fullPath, out info)) return info; }
        info = new AppInfo();
        info.Exe = System.IO.Path.GetFileName(fullPath);
        info.Path = ShortPath(fullPath);
        try
        {
            FileVersionInfo v = FileVersionInfo.GetVersionInfo(fullPath);
            info.Product = Clean(v.ProductName) ?? Clean(v.FileDescription);
            info.Company = Clean(v.CompanyName);
        }
        catch { }
        info.Signed = SignatureState(fullPath);
        info.Signer = info.Signed == "none" ? null : SignerName(fullPath);
        lock (Cache)
        {
            if (Cache.Count > 3000) Cache.Clear();
            Cache[fullPath] = info;
        }
        return info;
    }

    /// The signed-in person's own running programs (their Windows session only), one entry per program file, with a count.
    public static List<Dictionary<string, object>> RunningPrograms()
    {
        int session;
        using (Process self = Process.GetCurrentProcess()) session = self.SessionId;
        Dictionary<string, Dictionary<string, object>> seen = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);
        foreach (Process p in Process.GetProcesses())
        {
            try
            {
                if (p.SessionId != session) continue;
                string path = ProcessPath((uint)p.Id);
                if (path == null) continue;
                Dictionary<string, object> d;
                if (seen.TryGetValue(path, out d)) { d["count"] = (int)d["count"] + 1; continue; }
                d = ToDict(Info(path));
                d["count"] = 1;
                seen[path] = d;
            }
            catch { }
            finally { p.Dispose(); }
        }
        return new List<Dictionary<string, object>>(seen.Values);
    }

    public static Dictionary<string, object> ToDict(AppInfo i)
    {
        Dictionary<string, object> d = new Dictionary<string, object>();
        d["exe"] = i.Exe; d["path"] = i.Path; d["product"] = i.Product; d["company"] = i.Company;
        d["signer"] = i.Signer; d["signed"] = i.Signed;
        return d;
    }
}


static class App
{
    public static readonly bool Test = Env("NOTIQ_ACTIVITY_TEST") == "1";
    public static readonly bool Fake = Env("NOTIQ_ACTIVITY_FAKE") == "1";
    public static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    public static string Env(string name) { return Environment.GetEnvironmentVariable(name); }
    public static int EnvInt(string name, int fallback)
    {
        int v;
        return int.TryParse(Env(name), out v) && v > 0 ? v : fallback;
    }
    public static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

    static string OsName()
    {
        try
        {
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"))
            {
                string name = (k.GetValue("ProductName") as string) ?? "Windows";
                string build = (k.GetValue("CurrentBuild") as string) ?? "";
                string release = (k.GetValue("DisplayVersion") as string) ?? "";
                int b;
                // Windows 11 still reports "Windows 10" in ProductName; build 22000 and later is Windows 11.
                if (int.TryParse(build, out b) && b >= 22000) name = name.Replace("Windows 10", "Windows 11");
                return name + (build.Length > 0 ? " (build " + build + (release.Length > 0 ? ", " + release : "") + ")" : "");
            }
        }
        catch { return "Windows"; }
    }

    public static Dictionary<string, object> Hello()
    {
        Dictionary<string, object> m = new Dictionary<string, object>();
        m["type"] = "hello";
        m["t"] = Now();
        m["computer"] = Fake ? "TEST-PC" : Environment.MachineName;
        m["user"] = Fake ? "tester" : Environment.UserName;
        m["os"] = Fake ? "Windows (test)" : OsName();
        return m;
    }

    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            if (Array.IndexOf(args, "--check") >= 0) return Check();
            if (Array.IndexOf(args, "--bench") >= 0) return Bench();
            bool created;
            using (Mutex mutex = new Mutex(true, Test ? "Local\\NotiqProbe-test" : "Local\\NotiqProbe", out created))
            {
                if (!created) return 2;   // already running
                ProbeContext ctx = new ProbeContext();
                Application.Run(ctx);
                return 0;
            }
        }
        catch (Exception e)
        {
            try { Console.Error.WriteLine("NotiqProbe: " + e.GetType().Name + ": " + e.Message); } catch { }
            return 1;
        }
    }

    /// Whether the readings work on this PC. Only yes/no answers and counts are printed.
    static int Check()
    {
        Dictionary<string, object> r = new Dictionary<string, object>();
        uint pid = Probe.ForegroundPid();
        r["foreground"] = pid != 0 && Probe.ProcessPath(pid) != null;
        int all = 0, withPath = 0;
        foreach (Process p in Process.GetProcesses())
        {
            all++;
            try { if (Probe.ProcessPath((uint)p.Id) != null) withPath++; } catch { }
            p.Dispose();
        }
        r["processes"] = all;
        r["processesWithPath"] = withPath;
        r["idle"] = Probe.IdleSeconds() >= 0;
        r["signatureOfSelf"] = Probe.SignatureState(Application.ExecutablePath);
        bool ok = withPath > 0 && (bool)r["idle"];
        r["ok"] = ok;
        Console.Out.Write(Json.Serialize(r));
        Console.Out.Flush();
        return ok ? 0 : 1;
    }

    /// How long the readings take on this PC. Only timings and counts are printed.
    static int Bench()
    {
        Dictionary<string, object> r = new Dictionary<string, object>();
        Stopwatch sw = Stopwatch.StartNew();
        const int n = 200;
        for (int i = 0; i < n; i++)
        {
            string p = Probe.ProcessPath(Probe.ForegroundPid());
            if (p != null) Probe.Info(p);
            Probe.IdleSeconds();
        }
        r["sampleMs"] = Math.Round(sw.Elapsed.TotalMilliseconds / n, 3);
        sw.Restart();
        int programs = Probe.RunningPrograms().Count;
        r["listFirstMs"] = Math.Round(sw.Elapsed.TotalMilliseconds, 1);
        sw.Restart();
        for (int i = 0; i < 3; i++) Probe.RunningPrograms();
        r["listMs"] = Math.Round(sw.Elapsed.TotalMilliseconds / 3, 1);
        r["programs"] = programs;
        using (Process self = Process.GetCurrentProcess())
        {
            r["cpuSeconds"] = Math.Round(self.TotalProcessorTime.TotalSeconds, 2);
            r["workingSetMB"] = Math.Round(self.WorkingSet64 / 1048576.0, 1);
        }
        Console.Out.Write(Json.Serialize(r));
        Console.Out.Flush();
        return 0;
    }
}

/// The readings loop: a hidden message loop (Windows' lock and sleep events need one), timers for the readings, and a
/// thread that waits for NOTIQ to close the standard input.
class ProbeContext : ApplicationContext
{
    readonly Control ui = new Control();
    readonly System.Windows.Forms.Timer sampleTimer = new System.Windows.Forms.Timer();
    readonly System.Threading.Timer procTimer;
    readonly object writeLock = new object();
    readonly StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    volatile bool locked;
    bool stopping;
    int fakeTick;

    public ProbeContext()
    {
        IntPtr unused = ui.Handle;   // a window handle (never shown) for calls back onto this thread
        output.AutoFlush = true;
        SystemEvents.SessionSwitch += OnSessionSwitch;
        SystemEvents.PowerModeChanged += OnPowerModeChanged;
        SystemEvents.SessionEnding += OnSessionEnding;
        Send(App.Hello());
        sampleTimer.Interval = App.EnvInt("NOTIQ_ACTIVITY_SAMPLE_MS", 2000);
        sampleTimer.Tick += delegate { Sample(); };
        sampleTimer.Start();
        int procMs = App.EnvInt("NOTIQ_ACTIVITY_PROCS_MS", 60000);
        procTimer = new System.Threading.Timer(delegate { ListProcesses(); }, null, Math.Min(5000, procMs), procMs);
        // NOTIQ closing the standard input (or going away), or a "quit" line, stops the probe.
        Thread reader = new Thread(delegate ()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null) if (line.Trim() == "quit") break;
            }
            catch { }
            OnUi(delegate { Stop(); });
        });
        reader.IsBackground = true;
        reader.Start();
    }

    void OnUi(MethodInvoker fn)
    {
        try { if (ui.IsHandleCreated && !ui.IsDisposed) ui.BeginInvoke(fn); } catch { }
    }

    /// One JSON line. If NOTIQ is gone (the pipe is closed), the probe stops.
    void Send(Dictionary<string, object> m)
    {
        string line = App.Json.Serialize(m);
        bool failed = false;
        lock (writeLock)
        {
            try { output.WriteLine(line); }
            catch { failed = true; }
        }
        if (failed) OnUi(delegate { Stop(); });
    }

    void Sample()
    {
        if (locked || stopping) return;
        Dictionary<string, object> m = new Dictionary<string, object>();
        m["type"] = "fg";
        m["t"] = App.Now();
        if (App.Fake)
        {
            // Made-up readings for tests: two programs taking turns. Nothing on the PC is looked at.
            fakeTick++;
            string name = (fakeTick / 3) % 2 == 0 ? "FakeEditor.exe" : "FakeBrowser.exe";
            m["idle"] = 0;
            m["exe"] = name;
            m["path"] = "%USERPROFILE%\\Fake\\" + name;
            m["product"] = name.Replace(".exe", "");
            m["company"] = "Fake Ltd";
            m["signed"] = "none";
            Send(m);
            return;
        }
        m["idle"] = Probe.IdleSeconds();
        string path = Probe.ProcessPath(Probe.ForegroundPid());
        // No window in front, or the lock screen: no program is in use.
        if (path == null || Path.GetFileName(path).Equals("LockApp.exe", StringComparison.OrdinalIgnoreCase))
        {
            m["none"] = true;
            Send(m);
            return;
        }
        foreach (KeyValuePair<string, object> kv in Probe.ToDict(Probe.Info(path))) m[kv.Key] = kv.Value;
        Send(m);
    }

    void ListProcesses()
    {
        if (locked || stopping) return;
        try
        {
            List<object> list = new List<object>();
            if (App.Fake)
            {
                foreach (string name in new string[] { "FakeEditor.exe", "FakeBrowser.exe", "FakeHelper.exe" })
                {
                    Dictionary<string, object> d = new Dictionary<string, object>();
                    d["exe"] = name; d["path"] = "%USERPROFILE%\\Fake\\" + name; d["signed"] = "none"; d["count"] = 1;
                    list.Add(d);
                }
            }
            else
            {
                foreach (Dictionary<string, object> d in Probe.RunningPrograms()) list.Add(d);
            }
            Dictionary<string, object> m = new Dictionary<string, object>();
            m["type"] = "procs";
            m["t"] = App.Now();
            m["list"] = list;
            Send(m);
        }
        catch (Exception e) { try { Console.Error.WriteLine("NotiqProbe: process list: " + e.Message); } catch { } }
    }

    void SendSession(string ev)
    {
        Dictionary<string, object> m = new Dictionary<string, object>();
        m["type"] = "session";
        m["t"] = App.Now();
        m["event"] = ev;
        Send(m);
    }

    void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
    {
        switch (e.Reason)
        {
            case SessionSwitchReason.SessionLock: locked = true; SendSession("lock"); break;
            case SessionSwitchReason.SessionUnlock: locked = false; SendSession("unlock"); break;
            case SessionSwitchReason.RemoteDisconnect:
            case SessionSwitchReason.ConsoleDisconnect: locked = true; SendSession("disconnect"); break;
            // Reconnecting usually shows the lock screen first, which is not counted (LockApp.exe).
            case SessionSwitchReason.RemoteConnect:
            case SessionSwitchReason.ConsoleConnect: locked = false; SendSession("connect"); break;
            case SessionSwitchReason.SessionLogoff: SendSession("logoff"); break;
        }
    }

    void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
    {
        if (e.Mode == PowerModes.Suspend) { SendSession("suspend"); locked = true; }
        else if (e.Mode == PowerModes.Resume) { locked = false; SendSession("resume"); }
    }

    void OnSessionEnding(object sender, SessionEndingEventArgs e)
    {
        SendSession(e.Reason == SessionEndReasons.SystemShutdown ? "shutdown" : "logoff");
    }

    void Stop()
    {
        if (stopping) return;
        stopping = true;
        sampleTimer.Stop();
        procTimer.Dispose();
        SystemEvents.SessionSwitch -= OnSessionSwitch;
        SystemEvents.PowerModeChanged -= OnPowerModeChanged;
        SystemEvents.SessionEnding -= OnSessionEnding;
        ExitThread();
    }
}
