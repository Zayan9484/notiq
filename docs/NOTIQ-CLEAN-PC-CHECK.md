# NOTIQ: checking the package on a clean Windows PC

Stage 6 of [NOTIQ-PLAN.md](NOTIQ-PLAN.md). The automated package test installs into test folders on the development PC;
this check is the one thing it cannot do: a Windows account that has never had CueNote, Synora, Activity Recorder or NOTIQ.

**Where:** another PC, a virtual machine, or a **new local Windows user account on this PC** (Settings › Accounts ›
Other users › Add account). NOTIQ installs per user, so a new account has none of its files, settings or registry
entries. Windows Sandbox is not available on the development PC.

**What to copy there:** `dist/packages/NOTIQ-Desktop-<version>.zip` (or `-with-key.zip` to try AI notes with the
owner's key). Nothing else is needed: no Node, no Chrome extension, no administrator rights.

## Steps and what to expect

| # | Do | Expect |
|---|---|---|
| 1 | Unzip, open `READ ME FIRST.html` | The NOTIQ logo (blue circuit N on a dark tile), sections for activity insights and uninstalling |
| 2 | Double-click `NOTIQ.exe` | SmartScreen may warn (not code-signed): More info › Run anyway. NOTIQ installs and opens: the NOTIQ window, the floating button, the tray icon |
| 3 | Look at the Desktop, Start menu, taskbar and tray | "NOTIQ" with the NOTIQ icon everywhere; no Synora, CueNote or Electron icon |
| 4 | Settings › Apps › Installed apps | **NOTIQ**, with its version and icon |
| 5 | NOTIQ › Activity tab | "Turn on activity insights?" with what is and is never recorded; nothing is recorded yet |
| 6 | Turn insights on; use Chrome and Edge for a few minutes; leave the PC alone for over 2 minutes once | "Activity on" at the top; Refresh shows active and idle time, programs and websites |
| 7 | Create today's report | A PDF opens: NOTIQ logo, "Recorded on this PC …", figures, daily summary, applications, websites; no security sections |
| 8 | Start capturing › a YouTube video for a minute (with a key) | AI notes appear (this sends sound to Gemini: only with a key you may use) |
| 9 | Sign out and in again (or restart) | NOTIQ starts by itself (tray icon and floating button), activity insights still on |
| 10 | Tray › Quit NOTIQ | Today's report is saved first; Task Manager shows no NOTIQ or NotiqProbe left |
| 11 | Settings › Apps › NOTIQ › Uninstall › "Uninstall and delete my data" | NOTIQ closes if running; shortcuts, the Apps entry, `%LOCALAPPDATA%\Programs\NOTIQ`, `%APPDATA%\NOTIQ` and `%LOCALAPPDATA%\NOTIQ` are gone |

Write down anything unexpected (with the step number), and `notiq.log` (Settings › Open the diagnostics log) if
something fails before step 11.
