# NOTIQ (formerly CueNote)

**NOTIQ** is a Windows desktop app that shows where your time on the PC goes and writes AI notes for any meeting or
video. This repository also holds the **CueNote** Chrome/Edge extension it grew out of, the local server they share,
and a colleague test kit.

It is a working prototype, built and tested on Windows 11. Everything runs on your own PC.

## From CueNote to NOTIQ

| Version | What happened |
|---|---|
| CueNote 0.1–0.7 | A Chrome extension: timestamped study notes beside YouTube and Moodle videos, meeting notes for Google Meet, exports to Word, PDF and Markdown |
| CueNote Desktop 0.8–0.9 | The same notes as a Windows app for any window: Teams, Meet, Zoom, videos in any browser. The PC's sound comes from its own recorder, so no screen recording is needed for meetings; "who said what" for meetings |
| Synora 0.10 | Renamed and redesigned |
| **NOTIQ 0.11–0.15** | Renamed again, with **activity insights** built in: programs and their time, websites in Chrome and Edge, active and idle time, and a daily PDF report. A company mode seals the records so only the organisation can read them. Every earlier feature is kept |

The extension, the test kit and the server keep the CueNote name. Internal names (`CUENOTE_*` settings,
`window.cuenote`) are unchanged on purpose.

## Use it free: bring your own Gemini API key

AI notes use Google Gemini. NOTIQ and CueNote ship **without a key**: to use them free, use your own.

1. Go to **[aistudio.google.com/apikey](https://aistudio.google.com/apikey)** and sign in with a Google account.
2. Click **Create API key**, in a project **without billing**, so nothing can ever be charged.
3. Paste the key into NOTIQ when it asks (or later in Settings › AI connection › Gemini API key). For the server or extension, put it in a `.env` file
   next to `server.mjs` instead: `GEMINI_API_KEY=your-key`. The `.env` file is git-ignored.

Good to know: the free tier has daily limits (when they run out, NOTIQ says so and keeps your notes), and Google may
use free-tier inputs to improve its products, so use a paid or company-approved key for confidential meetings. Never
share your key or commit it. Activity insights never use AI or send anything anywhere.

## Download

Get `NOTIQ-Desktop-<version>.zip` from the **[Releases](https://github.com/Zayan9484/cuenote/releases)** page (Windows
10/11, 64-bit). Unzip it and run `NOTIQ.exe`: it installs itself for you, no administrator rights needed. NOTIQ is not
code-signed yet, so Windows SmartScreen may say it protected your PC: choose **More info › Run anyway**. Then add your
own Gemini key (below) for AI notes; activity insights work without one.

## NOTIQ desktop app

**Run from source** (Windows, Node 22+):

```bash
npm install              # Electron (MIT) and its packager, development only
npm run desktop          # build the PC sound recorder and start NOTIQ
npm run package:desktop  # dist/packages/NOTIQ-Desktop-<version>.zip, then its install checks
```

The zip installs per user without administrator rights: unzip and run `NOTIQ.exe`. It adds itself to the Start menu,
starts with Windows, and can be removed in **Settings › Apps**. It is not code-signed, so Windows SmartScreen asks
once ("More info › Run anyway").

**AI notes:** pick a meeting or a video and its window. NOTIQ records what the PC plays (and your microphone for
meetings), writes notes as it goes, then a meeting summary with decisions, action items and who said what, or a process
diagram. Notes are saved on your PC and export to Word, PDF or Markdown.

**Activity insights** are off until you turn them on in the Activity tab:

| Recorded | Never recorded |
|---|---|
| Which program is in front, and for how long | Keystrokes, passwords, anything typed |
| Websites in Chrome and Edge (all profiles): the site's address and the time, from the browsers' own history | Page titles, full web addresses, searches, page or message contents |
| Idle time (2 minutes without input), lock, sleep and wake | Screenshots, the microphone, the camera, private browsing |

The Activity tab shows today's active and idle time, programs and websites. A daily PDF report (figures, a short
summary in plain sentences, an hour-by-hour chart, applications, websites) is made at 18:00, after midnight, on
request and when you quit. Records stay in `%LOCALAPPDATA%\NOTIQ\activity` for 30 days.

**Company mode** (set by IT with a registry policy) records from the start, with a visible notice and indicator, and
seals every record with the organisation's public key (RSA-OAEP and AES-256-GCM, Node's built-in crypto): neither
the person nor NOTIQ can read them back. The organisation reads them with `NOTIQ.exe --company-tool` and its private
key. See [docs/NOTIQ-DEPLOYMENT.md](docs/NOTIQ-DEPLOYMENT.md), and [docs/NOTIQ-CLEAN-PC-CHECK.md](docs/NOTIQ-CLEAN-PC-CHECK.md)
for checking a package on a fresh PC.

## CueNote extension

```bash
npm install --no-save mermaid@11.12.0
npm run setup            # copy Mermaid into vendor/ and record the demo lesson video
npm start                # local server and demo page at http://127.0.0.1:4173/
npm run build:extension  # dist/extension
```

In Chrome, open `chrome://extensions`, turn on **Developer mode**, **Load unpacked** and choose `dist/extension`. Open
a YouTube video (or the demo page) and click the CueNote icon. AI notes need the server with a key (above). Hosting it
for a team is in [docs/IT-HANDOFF.md](docs/IT-HANDOFF.md). The Moodle support is shown against a demo site,
`lms.example.test`.

## Tests

```bash
npm run verify           # every suite (about 20 minutes)
npm run verify:desktop   # the desktop app (about 7 minutes)
npm run verify:activity  # activity insights and company mode
```

The tests make no external requests: AI calls go to a local test double, activity tests use made-up readings and
browser histories, desktop windows open off-screen without focus, and browsers run headless.

## Layout

```
desktop/        NOTIQ (Electron): main process, pages, PC sound recorder source
activity/       activity insights: controller, service, Windows probe source, rules, encryption, company tool
server.mjs      the local server (127.0.0.1 only): notes, AI and export APIs
extension/      CueNote Chrome extension (MV3)
lib/, shared/   AI provider, exports, and modules shared by the pages
kit/            the colleague test kit
scripts/        builds, packaging and the test suites
docs/           IT notes
```

## Licence

MIT: see [LICENSE](LICENSE). The software comes without warranty.

## Third-party code

Electron 45 (MIT) and @electron/packager (BSD-2-Clause) are development dependencies; Mermaid 11.12.0 (MIT) is
bundled at build time and not committed. NOTIQ's Windows helpers (`NotiqAudio.exe`, `NotiqProbe.exe`) are built from
the C# sources here with Windows' own compiler.
