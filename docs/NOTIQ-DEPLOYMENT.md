# NOTIQ: notes for IT

How the NOTIQ desktop app (0.15.0) installs, where it keeps data, and how a company deployment is set. Plan and
decisions: [NOTIQ-PLAN.md](NOTIQ-PLAN.md). The CueNote browser extension's hosting is in [IT-HANDOFF.md](IT-HANDOFF.md).

## Install and uninstall

| Item | Value |
|---|---|
| Package | `NOTIQ-Desktop-<version>.zip` (about 147 MB): unzip and run `NOTIQ.exe` |
| Install | Per user, no administrator rights: `%LOCALAPPDATA%\Programs\NOTIQ`; Desktop and Start menu shortcut `NOTIQ.lnk` |
| Start with Windows | `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` › `NOTIQ` = `"…\NOTIQ.exe" --background` |
| Settings › Apps | `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\NOTIQ` |
| Uninstall (asks) | `"%LOCALAPPDATA%\Programs\NOTIQ\NOTIQ.exe" --uninstall` |
| Uninstall, unattended | add `--keep-data` (the QuietUninstallString) or `--delete-data`; a running NOTIQ is closed first |
| Update | Run the newer `NOTIQ.exe` while NOTIQ is not running; data and settings stay |
| Replaces | Synora (0.10.x) and CueNote Desktop (their notes move to NOTIQ), and the standalone Activity Recorder (uninstalled; its records move to NOTIQ) |
| Signing | Not code-signed yet: SmartScreen warns until a company certificate is used |

## Data (all on the PC; nothing is uploaded by NOTIQ itself)

| Folder | What |
|---|---|
| `%APPDATA%\NOTIQ` | Settings, saved notes and recordings, `logs\notiq.log` (diagnostics: no notes, sound or activity) |
| `%LOCALAPPDATA%\NOTIQ\activity` | Activity records (`data\<day>.jsonl`, kept 30 days), reports (`reports\NOTIQ-Report-<day>-<PC>.pdf`, kept 90 days), consent, browser-history position, service log |

AI notes send the session's sound and screenshots to Google Gemini with the key configured in NOTIQ. Activity
insights send nothing anywhere.

## Activity insights

- **Recorded:** the program in front and for how long; idle time (2 minutes without input); lock, sleep and wake;
  running programs with their publisher and signature; Chrome and Edge visits (all profiles) as site address and time
  only, read from the browsers' own history.
- **Never recorded:** keystrokes, passwords, typed text, window or page titles, full addresses, searches, page or
  message contents, screenshots, microphone, camera, private browsing.
- **Categories:** `activity\rules\categories.json` in the app; an organisation's own file at
  `%LOCALAPPDATA%\NOTIQ\activity\rules\categories.json` replaces it (for example to name internal portals).

## Company deployment (0.15.0)

**Once, on the organisation's own PC** (not an employee's):
1. Unzip the NOTIQ package there and run `NOTIQ.exe --company-tool` (it does not install NOTIQ).
2. Under **Make your organisation's key**, choose an empty folder and a passphrase of at least 12 characters. It writes:
   - `notiq-company-private-key.pem`: the private key, protected by the passphrase. Keep it and the passphrase with
     the people allowed to read the records. Lost: the records cannot be read. Leaked with the passphrase: they can.
   - `NOTIQ-company-policy.reg`: for IT;
   - `notiq-company-public-key.txt`: the public key alone.

   Unattended: `NOTIQ.exe --company-keygen --out <folder> --passphrase-env <NAME>`.

**On each company PC**, set the policy (Group Policy, a script, or by importing the .reg file as administrator; a
normal user cannot write HKLM):

```
HKLM\SOFTWARE\Policies\NOTIQ
  Mode      (REG_SZ) = company
  PublicKey (REG_SZ) = <the public key, base64>
```

In company mode:
- recording starts with NOTIQ (no opt-in), with a notice the person acknowledges and a visible "Activity recorded"
  indicator: never hidden (decision 5);
- every record is **sealed** to the organisation's public key in `%LOCALAPPDATA%\NOTIQ\activity\company\data\<day>.jsonl.enc`:
  the person, and NOTIQ itself, cannot read them; the PC makes no reports;
- without a usable `PublicKey`, nothing is recorded and NOTIQ says it is waiting for the organisation's key;
- NOTIQ's own windows are refused the records, reports, the folder and switching recording off;
- the person's own records from before the PC became a company PC stay in `activity\` as they were;
- uninstalling with "delete my data" keeps the activity records.

**Reading the records:** copy a PC's `%LOCALAPPDATA%\NOTIQ\activity\company` folder to the organisation's PC (moving it
is IT's: a share, remote management or a USB stick), run `NOTIQ.exe --company-tool`, and under **Read company records**
choose the folder, the private key file, the passphrase and a folder for the reports. Unattended:
`NOTIQ.exe --company-report --records <folder> --key <file> --out <folder> [--day YYYY-MM-DD] --passphrase-env <NAME>`.
Each report notes records that could not be read (missing, damaged or changed, or sealed to another key).

**Limits:** the person cannot read company records, but can still delete them, quit NOTIQ or uninstall it; a deleted
day file, or the last records of a run cut off, leave no trace; while NOTIQ runs, the current run's key is in its
memory (an administrator with debugging tools could reach that day's records). Collecting the records centrally is not
built (no backend, by the brief). Report times are shown in the reading PC's time zone.
