// "CueNote Background.exe": starts the CueNote server on this PC with no window (at Windows sign-in, and from
// CueNote.exe). It runs the bundled Node runtime with app\launcher.mjs --server and waits for nothing.
// Built by scripts/package-testkit.mjs as a Windows (windowless) program with the C# compiler that ships with Windows.
using System;
using System.Diagnostics;
using System.IO;

class CueNoteBackground
{
    static int Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(dir, "runtime", "node.exe");
        string launcher = Path.Combine(dir, "app", "launcher.mjs");
        if (!File.Exists(node) || !File.Exists(launcher)) return 1;
        var start = new ProcessStartInfo(node, "\"" + launcher + "\" --server")
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir,
        };
        using (var p = Process.Start(start))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
