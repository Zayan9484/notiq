// "CueNote.exe" for the test kit: the double-click target with the CueNote icon. It runs the kit's own Node
// runtime with app\launcher.mjs in this console window (which shows the key prompt and status messages).
// Built by scripts/package-testkit.mjs with the C# compiler that ships with Windows (.NET Framework 4).
using System;
using System.Diagnostics;
using System.IO;

class CueNote
{
    static int Main()
    {
        Console.Title = "CueNote";
        string kit = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(kit, "runtime", "node.exe");
        string launcher = Path.Combine(kit, "app", "launcher.mjs");
        if (!File.Exists(node) || !File.Exists(launcher))
        {
            Console.WriteLine("CueNote files are missing. Unzip the whole CueNote-TestKit folder and run CueNote.exe from inside it.");
            Console.ReadLine();
            return 1;
        }
        // Arguments are passed on (the kit check runs "CueNote.exe --check").
        string args = "\"" + launcher + "\"";
        string[] given = Environment.GetCommandLineArgs();
        for (int i = 1; i < given.Length; i++) args += " \"" + given[i] + "\"";
        var start = new ProcessStartInfo(node, args) { UseShellExecute = false, WorkingDirectory = kit };
        using (var p = Process.Start(start))
        {
            p.WaitForExit();
            if (p.ExitCode != 0)
            {
                Console.WriteLine();
                Console.WriteLine("CueNote stopped. Press Enter to close this window.");
                Console.ReadLine();
            }
            return p.ExitCode;
        }
    }
}
