# CueNote

CueNote is a Chrome extension for taking timestamped notes while watching a video. It pairs selected frames with narration so a note can capture details shown on screen. You can pause AI notes, write a personal note, capture a frame, and export a study guide with diagrams.

The public build includes YouTube support, an original demo lesson, and a simulated Moodle integration on lms.example.test. It is a developer prototype. Bring your own provider credentials for live AI.

## Run it

Requirements: Windows with Node 22+, Google Chrome (116 or later) or Microsoft Edge, and Python 3 with
`pypdfium2` (only for verification). Microsoft Word is used only to verify the `.docx` export. The demo setup uses a local installation of Mermaid.

```bash
npm install --no-save mermaid@11.12.0
npm run setup            # copy the local Mermaid build into vendor/, then record the demo video (~50 s)
npm start                # backend + demo page at http://127.0.0.1:4173/
npm run build:extension  # assemble the extension in dist/extension
npm run verify           # player, export and extension checks (AI calls go to a local test double)
```

`npm run export` writes the three export files to `exports/`. Verification screenshots and rendered
pages go to `tmp/verify/`. These folders, plus `generated/`, `vendor/` and `dist/`, are git-ignored.

### CueNote extension

**On this PC (developer build):**
1. Run `npm run build:extension`, then `npm start`. Restart `npm start` after pulling changes.
2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select
   `dist/extension`. After rebuilding, click the extension's reload icon.
3. Open a YouTube video (or the local demo at http://127.0.0.1:4173/) and click the CueNote icon.

**For employees:** the employee build talks to one company-hosted HTTPS backend, fixed at build time, and
needs company sign-in. See [docs/IT-HANDOFF.md](docs/IT-HANDOFF.md) for hosting, sign-in and private
Chrome distribution. `npm run package:employee -- --backend https://<host>` writes the signed `.crx`, the
Web Store `.zip`, `updates.xml` and `package-info.json` to `dist/packages/`.

What works without the backend: the panel, playback controls, writing your own notes (stored in the
browser) and Markdown export. AI notes and Word/PDF export need the backend.

### AI notes with Gemini (backend only)

Create a `.env` file next to `server.mjs`. It is git-ignored and is read only by the backend:

```
GEMINI_API_KEY=your-key-from-a-project-without-billing
GEMINI_MODEL=gemini-3.5-flash-lite
```

- Only free-tier models in `FREE_TIER_MODELS` (`lib/ai/config.mjs`) are accepted: currently `gemini-3.5-flash-lite`, checked against Google's docs on 2026-11-03. `gemini-2.5-flash` was removed because it is deprecated. There is no fallback to
  another model or to paid usage. Use a key from a Google AI Studio project with **billing disabled**, so
  usage can't be charged. Note that Google may use free-tier inputs to improve its products.
- When the quota runs out, the panel shows it, capture stops, and all notes stay.
- The backend only accepts audio and frames from the local demo page and the sites in `ALLOWED_SITES`
  (default `youtube.com`; comma-separated; https only). A new site also needs adding to the
  extension manifest's `host_permissions` and `content_scripts`.
- `node server.mjs --no-ai` starts the backend with AI requests disabled, even if `.env` holds a key.
- http://127.0.0.1:4173/?notes=saved-gemini replays the notes saved from the approved live run
  (`tmp/verify/live/live-ai-notes.json`), labeled "Saved Gemini notes". It reads a local file and makes no AI request.
- `node scripts/live-ai-test.mjs --approve-sending-demo-video` sends the demo video's audio and frames
  to Gemini. It passes if a generated note captures the on-screen 14-day approval rule.

## What is real and what is simulated

| Part | Status |
| --- | --- |
| Demo lesson video (3 steps, narration, captions) | **Real.** Generated locally from original content: Windows speech for narration, recorded with headless Chrome. |
| On-screen-only detail ("Loans longer than 14 days need manager approval") | **Real** in the video. It is shown in step 2 and never spoken. |
| Player, "Take notes" button, reveal during playback, timestamp seeking, `?t=` deep links | **Real.** |
| "Take notes" choice in the web player: **Write my own notes** or **AI notes** | **Real.** The web player's AI option still shows prewritten demo notes, labeled as a demo. |
| Learner-written notes (web player and extension) | **Real.** One shared module (`shared/manual-notes.js`): "Add note" captures the time and pauses; Save resumes only if the video was playing; Cancel restores the earlier state; empty notes are rejected. Stored per video: localStorage in the web player, `chrome.storage.local` in the extension. |
| One notes document (web player and extension): AI study-note sections and "My note" blocks in video order, filter All / AI notes / My notes, "N" to start a note | **Real.** `shared/notes-doc.js`. |
| Study-note sections: heading, video-frame screenshot, points grouped under one colored heading per run of the same kind (STEPS, RULES, DEFINITIONS, WHY IT MATTERS, EXAMPLES, TIPS, WARNINGS; NOTES for untagged points beside them), nested sub-points, "On screen" marker, typed in as they arrive | **Real** rendering, the same in the panel, web player, Markdown, Word and PDF (`groupPoints` in `shared/export-format.js`), including notes saved before grouping existed. Frames are captured locally (from the page's video), never downloaded. |
| Screenshots: camera button (one frame per click, no confirmation, playback untouched, works with AI off), optional "Capture on hover" (once per hover; a click in the same hover adds nothing) | **Real; checked locally** (`scripts/verify-screenshots.mjs`). Saved at the video's own resolution (JPEG 92 %, never upscaled) in `chrome.storage.local`, one entry per image; AI section frames are kept the same way while the AI still gets 960 px frames. If storage is full, a smaller frame is kept, then the screenshot is refused; saved notes are never touched. Images leave the browser only in an export. |
| Demo Moodle pilot: YouTube videos embedded in H5P activities on `lms.example.test/moodle` | **Checked locally only, against a fake Moodle lesson** (`scripts/verify-lms.mjs`: Chrome maps the LMS and YouTube host names to local servers; the real LMS is never contacted). The panel finds the embedded player's frame and sends every command there; notes are keyed by activity + video and titled after the activity; exports link back to the activity (`…view.php?id=…#t=…`). The embedded player is left alone on any other site. **AI notes stay off in the LMS** until its host is added to `ALLOWED_SITES` on the backend. |
| AI note controls: "Start AI notes" → "Pause notes" → "Resume notes", plus "New notes from start" | **Real; checked locally** (`scripts/verify-ai-controls.mjs`, and in a Moodle lesson in `verify-lms.mjs`). Pause leaves the video playing and sends the partial batch once; "Notes paused at 01:00" is kept with the video. Resume appends from where the video plays (waiting while it is paused). "New notes from start" asks once, goes back to 00:00 and replaces only this video's AI sections, their frame screenshots and the diagram — not my notes, my screenshots or other videos — and keeps the notes if the player cannot go back. Each restart starts a new session, so an answer still on its way from the old one is dropped. |
| Notes stay with their video | **Real; checked locally** (`scripts/verify-ownership.mjs`). Batches, late AI answers, diagrams and screenshots are saved under the video they came from, even after YouTube autoplays the next video; Back restores that video's title and notes. |
| "Watching your video" status with a countdown to the next batch, and "Making your notes…" | **Real.** |
| Playback bar next to the notes: slower/faster (0.5x–2x), back/forward 10 s, play/pause, mute, volume | **Real.** `shared/playback-bar.js`; in the extension it drives the page's video. |
| AI settings: note language and detail (concise/detailed) | **Real** in the extension; sent with each batch. |
| AI capture (only between Start and Stop; on-page and panel indicators; 15–60 s batches, 1 minute by default and chosen in the share prompt (30 seconds or 1 minute) or Settings, of 16 kHz WAV audio (recorded by an AudioWorklet bundled with the extension, while the video keeps playing aloud) plus up to 4–6 frames, keeping the biggest visual changes) | **Real**, and verified end to end. |
| YouTube support: main player, ads skipped, in-page video switching, notes and consent kept per video, exports linking to `youtube.com/watch?v=…&t=…s` | **Real; checked locally against a fake YouTube page** (`scripts/verify-youtube-sim.mjs`: Chrome maps www.youtube.com to a local HTTPS server, and AI calls go to the test double). It has not been run on youtube.com itself. |
| Gemini provider (`lib/ai/gemini.mjs`) | **Built.** Live runs on 2026-11-03: the first (one-line format) caught the on-screen 14-day rule; the second (study-notes format) summarised it away. Automated checks use a local fake Gemini server, labeled "TEST DOUBLE". |
| On-screen notice safeguard | **Real; not yet run against Gemini.** The model must first list every notice, rule or limit shown on screen (`onScreenNotices`). The prompt requires each rule, limit or number to be its own point. Any listed notice still missing from the notes is added back by the backend as an on-screen [Rule] point (`restoreNotices`, offline checks in `scripts/verify-ai-prompt.mjs`). |
| Mermaid diagram | **Real** rendering. In the web player the diagram comes from the demo notes; in the extension it is requested from the provider after Stop. |
| Markdown, Word and PDF exports | **Real.** Set in Consolas. "My notes — Written by the learner" stays separate from the AI notes, which export as headed sections with tagged and nested points (real Word bullet lists). Timestamps link back to the video. Word and PDF embed each section's frame and each screenshot at full resolution across the text width (but at 144 ppi or more, so small videos are not blown up), plus diagrams rendered from Mermaid; Markdown keeps the editable Mermaid source and, with screenshots, downloads as a .zip with an `images/` folder. Real AI notes carry no "generated by" label; demo and test-double notes keep theirs. |

## Layout

```
server.mjs                 local backend (127.0.0.1 only): static files, notes API, AI segment API, exports
app/                       web player UI
shared/                    browser modules used by the web player and the extension (manual notes, API, Mermaid)
extension/                 Chrome MV3 extension source (side panel, content script); built into dist/extension
lib/ai/                    backend-only AI config (.env, free-tier allowlist, pilot guard) and Gemini provider
lib/notes/providers.mjs    note-provider interface for the web player: demo provider + approved-model stub
lib/export/                markdown.mjs, docx.mjs (+ zip.mjs), render.mjs (Mermaid → PNG, PDF via Chrome)
lib/chrome.mjs             minimal Chrome DevTools Protocol driver (Node built-ins only; loads unpacked extensions)
lib/webm.mjs               adds a Duration to MediaRecorder WebM output so the seek bar works
content/demo-lesson/       original demo lesson script and prewritten demo notes
scripts/                   video generator, export CLI, extension build, verification and live test scripts
```

## Third-party code

Mermaid 11.12.0 (MIT) is copied at setup time from an existing local install
(`scripts/vendor-mermaid.mjs`) and bundled into the built extension. It is not committed. Set
`MERMAID_JS` to point at a different `mermaid.min.js` if needed.
