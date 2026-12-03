# NOTIQ

**NOTIQ** is a Windows app that writes **AI notes for any meeting or video** and shows **where your time on the PC
goes**. Everything runs on your own PC; you bring your own free Gemini key for the AI part.

- **AI notes** for Microsoft Teams, Google Meet, Zoom, YouTube or any video window: notes as you go, then a meeting
  summary (decisions, action items, open questions, who said what) or a process diagram. Export to Word, PDF or Markdown.
- **Activity insights** (off until you turn them on): programs and their time, Chrome and Edge websites, active and
  idle time, and a daily PDF report.
- **Company mode** for IT: records sealed so that only the organisation can read them.

NOTIQ started as **CueNote**, a Chrome extension for study notes beside videos; the extension is still in this
repository (see [History](#history)).

## Get started (3 steps)

1. **Download** `NOTIQ-Desktop-<version>.zip` from the **[latest release](https://github.com/Zayan9484/notiq/releases/latest)**
   (Windows 10 or 11, 64-bit, about 147 MB).
2. **Install:** unzip it and run `NOTIQ.exe`. It installs itself for you (no administrator rights), adds NOTIQ to the
   Start menu and starts with Windows. NOTIQ isn't code-signed yet, so if Windows SmartScreen says it protected your PC,
   choose **More info › Run anyway**.
3. **Add your free Gemini key** for AI notes (below). Activity insights work without one.

## Use it free: your own Gemini API key

NOTIQ ships **without an API key**. A free key from Google is enough:

1. Open **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)** and sign in with a Google account.
2. Click **Create API key**, in a new project or one **without billing**, so nothing can ever be charged.
3. In NOTIQ, open **Settings** (the sliders button, top right) › **AI connection** › **Gemini API key**, paste the key
   and click **Save**.

The key stays on your PC, for your Windows user only. The free tier has daily limits: when they run out, NOTIQ says so,
keeps your notes and carries on after the reset. Google may use free-tier inputs to improve its products, so use a paid
or organisation-approved key for confidential meetings. Never share or commit your key. Step-by-step help, limits and
troubleshooting: **[docs/GEMINI-API-KEY.md](docs/GEMINI-API-KEY.md)**.

## Activity insights and privacy

Turn them on in NOTIQ's **Activity** tab. The tab shows today's active and idle time, programs and websites, and a daily
PDF report is made at 18:00, after midnight, on request and when you quit. Records stay on your PC, in
`%LOCALAPPDATA%\NOTIQ\activity`, for 30 days. Turn them off any time in Settings.

| Recorded | Never recorded |
|---|---|
| Which program is in front, and for how long | Keystrokes, passwords, anything typed |
| Websites in Chrome and Edge (all profiles): the site's address and the time, from the browsers' own history | Page titles, full web addresses, searches, page or message contents |
| Idle time (2 minutes without input), lock, sleep and wake | Screenshots, the microphone, the camera, private browsing |

AI notes send the session's sound (and, for videos, a few frames) to Google Gemini with your key. Activity insights
never use AI and never send anything anywhere.

## For IT: company mode

Set by a registry policy, company mode records from the start, with a visible notice and indicator, and seals every
record with the organisation's public key (RSA-OAEP and AES-256-GCM, Node's built-in crypto): neither the person nor
NOTIQ can read them back. The organisation makes its key pair and reads the records with `NOTIQ.exe --company-tool`.
See [docs/NOTIQ-DEPLOYMENT.md](docs/NOTIQ-DEPLOYMENT.md), and [docs/NOTIQ-CLEAN-PC-CHECK.md](docs/NOTIQ-CLEAN-PC-CHECK.md)
to check a package on a fresh PC.

## Build from source

Windows, Node 22 or later.

```bash
npm install              # Electron (MIT) and its packager, development only
npm run desktop          # build NOTIQ's Windows helpers and start NOTIQ
npm run package:desktop  # dist/packages/NOTIQ-Desktop-<version>.zip, then its install checks
```

For AI notes when running from source, put your key in a `.env` file next to `server.mjs`: `GEMINI_API_KEY=your-key`
(git-ignored; never commit it), or save it in NOTIQ's Settings.

**Tests** make no external requests (AI calls go to a local test double, activity tests use made-up data, windows
open off-screen, browsers run headless):

```bash
npm run verify           # every suite (about 20 minutes)
npm run verify:desktop   # the desktop app (about 7 minutes)
npm run verify:activity  # activity insights and company mode
```

## The CueNote extension

The Chrome/Edge extension NOTIQ grew out of: timestamped study notes in a side panel beside YouTube videos, and meeting
notes for Google Meet.

```bash
npm install --no-save mermaid@11.12.0
npm run setup            # copy Mermaid into vendor/ and record the demo lesson video
npm start                # local server and demo page at http://127.0.0.1:4173/ (reads .env for the key)
npm run build:extension  # dist/extension
```

In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `dist/extension`.
Open a YouTube video (or the demo page) and click the CueNote icon. Hosting it for a team:
[docs/IT-HANDOFF.md](docs/IT-HANDOFF.md). Its Moodle support is shown against a demo site, `lms.example.test`.

## History

| Version | What happened |
|---|---|
| CueNote 0.1–0.7 | A Chrome extension: timestamped study notes beside YouTube and Moodle videos, meeting notes for Google Meet, exports to Word, PDF and Markdown |
| CueNote Desktop 0.8–0.9 | The same notes as a Windows app for any window. The PC's sound comes from its own recorder, so meetings need no screen recording; "who said what" |
| Synora 0.10 | Renamed and redesigned |
| **NOTIQ 0.11 and later** | Renamed again, with activity insights, a daily report, company mode and the company tool; every earlier feature kept |

The extension, the colleague test kit and the local server keep the CueNote name, and internal names (`CUENOTE_*`
settings, `window.cuenote`) are unchanged on purpose. This repository was called `cuenote` until December 2026;
GitHub forwards the old address.

## Layout

```
desktop/        NOTIQ (Electron): main process, pages, the PC sound recorder's source
activity/       activity insights: controller, service, Windows probe source, rules, encryption, company tool
server.mjs      the local server (127.0.0.1 only): notes, AI and export APIs
extension/      the CueNote Chrome extension (MV3)
lib/, shared/   AI provider, exports, and modules shared by the pages
kit/            the colleague test kit
scripts/        builds, packaging and the test suites
docs/           the Gemini key guide and IT notes
```

## Licence and third-party code

MIT: see [LICENSE](LICENSE). The software comes without warranty.

Electron 45 (MIT) and @electron/packager (BSD-2-Clause) are development dependencies; Mermaid 11.12.0 (MIT) is
bundled at build time and not committed. NOTIQ's Windows helpers (`NotiqAudio.exe`, `NotiqProbe.exe`) are built from
the C# sources here with Windows' own compiler.
